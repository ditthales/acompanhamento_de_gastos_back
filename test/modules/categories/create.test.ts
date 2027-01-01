import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwner, resetDb } from '../../helpers/db.js';
import { addMember, makeCategory, makeRegisteredUser, makeUser } from '../../helpers/factories.js';

interface CategoryBody {
  id: string;
  parent_id: string | null;
  code: string | null;
  name: string;
  scope: string;
  color: string | null;
  sort_order: number;
  archived_at: string | null;
}

interface ErrorBody {
  error: { code: string; details?: { field?: string; issue: string }[] };
}

describe('POST {ws}/categories (BE-036)', () => {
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
      url: `/v1/workspaces/${workspaceId}/categories`,
      headers: await login(user),
      payload: payload as Record<string, unknown>,
    });

  /** Categoria padrão do workspace (criada no cadastro) pelo código. */
  const defaultCategory = async (workspaceId: string, code: string) => {
    const { rows } = await asOwner<{ id: string; color: string }>(
      `SELECT id, color FROM categories WHERE workspace_id = $1 AND code = $2`,
      [workspaceId, code],
    );
    return rows[0]!;
  };

  const categoriesNamed = async (workspaceId: string, name: string) => {
    const { rows } = await asOwner<{ id: string }>(
      `SELECT id FROM categories WHERE workspace_id = $1 AND name = $2`,
      [workspaceId, name],
    );
    return rows;
  };

  it('exemplo da issue: 201, Location, sort_order 0 e os campos enviados', async () => {
    const ana = await makeRegisteredUser();

    const res = await create(ana, ana.workspaceId, { code: 'LK', name: 'Pet', color: '#A64D79' });

    expect(res.statusCode).toBe(201);
    const body = res.json<CategoryBody>();
    expect(body).toEqual({
      id: body.id,
      parent_id: null,
      code: 'LK',
      name: 'Pet',
      scope: 'expense',
      color: '#A64D79',
      sort_order: 0,
      archived_at: null,
    });
    expect(body.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.headers.location).toBe(`/v1/workspaces/${ana.workspaceId}/categories/${body.id}`);
    expect(await categoriesNamed(ana.workspaceId, 'Pet')).toEqual([{ id: body.id }]);
  });

  it('teste 1: código em minúsculas vira maiúsculas; scope padrão expense', async () => {
    const ana = await makeRegisteredUser();

    const res = await create(ana, ana.workspaceId, { code: 'lk', name: 'Pet' });

    expect(res.statusCode).toBe(201);
    expect(res.json<CategoryBody>()).toMatchObject({ code: 'LK', scope: 'expense', color: null });
    const { rows } = await asOwner<{ code: string }>(`SELECT code FROM categories WHERE id = $1`, [
      res.json<CategoryBody>().id,
    ]);
    expect(rows).toEqual([{ code: 'LK' }]);
  });

  it('só o nome: 201 sem código, cor nem pai; nome sem espaços nas pontas', async () => {
    const ana = await makeRegisteredUser();

    const res = await create(ana, ana.workspaceId, { name: '  Presentes  ' });

    expect(res.statusCode).toBe(201);
    expect(res.json<CategoryBody>()).toMatchObject({
      parent_id: null,
      code: null,
      name: 'Presentes',
      scope: 'expense',
      color: null,
      sort_order: 0,
    });
  });

  it('grava scope, sort_order e code null explícitos', async () => {
    const ana = await makeRegisteredUser();

    const res = await create(ana, ana.workspaceId, {
      name: 'Bônus',
      code: null,
      scope: 'income',
      color: null,
      parent_id: null,
      sort_order: -3,
    });

    expect(res.statusCode).toBe(201);
    expect(res.json<CategoryBody>()).toMatchObject({
      code: null,
      scope: 'income',
      sort_order: -3,
    });
  });

  it('teste 2: código CF (já existe no padrão): 409 DUPLICATE_CODE, também em minúsculas', async () => {
    const ana = await makeRegisteredUser();

    for (const code of ['CF', 'cf']) {
      const res = await create(ana, ana.workspaceId, { code, name: 'Comida fora' });

      expect(res.statusCode).toBe(409);
      expect(res.json<ErrorBody>().error.code).toBe('DUPLICATE_CODE');
      expect(res.json<ErrorBody>().error.details).toEqual([{ field: 'code', issue: 'taken' }]);
    }
    expect(await categoriesNamed(ana.workspaceId, 'Comida fora')).toEqual([]);
  });

  it('mesmo código de uma categoria arquivada ou de outro workspace: 201', async () => {
    const ana = await makeRegisteredUser();
    const bia = await makeRegisteredUser();
    await makeCategory({ id: ana.workspaceId }, { code: 'LK', name: 'Antiga', archived: true });
    await makeCategory({ id: bia.workspaceId }, { code: 'PT', name: 'Pet da Bia' });

    expect((await create(ana, ana.workspaceId, { code: 'LK', name: 'Pet' })).statusCode).toBe(201);
    expect((await create(ana, ana.workspaceId, { code: 'PT', name: 'Pets' })).statusCode).toBe(201);
  });

  it('nome repetido é aceito (só o código é único)', async () => {
    const ana = await makeRegisteredUser();

    const res = await create(ana, ana.workspaceId, { name: 'Comer fora' });

    expect(res.statusCode).toBe(201);
    expect(await categoriesNamed(ana.workspaceId, 'Comer fora')).toHaveLength(2);
  });

  it('teste 3: subcategoria de Transporte: 201 com parent_id e a cor do pai', async () => {
    const ana = await makeRegisteredUser();
    const transporte = await defaultCategory(ana.workspaceId, 'T');

    const res = await create(ana, ana.workspaceId, {
      code: 'TU',
      name: 'Uber',
      parent_id: transporte.id,
    });

    expect(res.statusCode).toBe(201);
    expect(res.json<CategoryBody>()).toMatchObject({
      parent_id: transporte.id,
      code: 'TU',
      name: 'Uber',
      color: transporte.color,
    });
    const { rows } = await asOwner<{ color: string | null }>(
      `SELECT color FROM categories WHERE id = $1`,
      [res.json<CategoryBody>().id],
    );
    expect(rows).toEqual([{ color: null }]);
  });

  it('subcategoria com cor própria devolve a dela', async () => {
    const ana = await makeRegisteredUser();
    const transporte = await defaultCategory(ana.workspaceId, 'T');

    const res = await create(ana, ana.workspaceId, {
      name: 'Gasolina',
      parent_id: transporte.id,
      color: '#123456',
    });

    expect(res.statusCode).toBe(201);
    expect(res.json<CategoryBody>().color).toBe('#123456');
  });

  it('teste 3: subcategoria de uma subcategoria: 422 BUSINESS_RULE max_depth', async () => {
    const ana = await makeRegisteredUser();
    const transporte = await defaultCategory(ana.workspaceId, 'T');
    const uber = await makeCategory(
      { id: ana.workspaceId },
      { name: 'Uber', parent_id: transporte.id },
    );

    const res = await create(ana, ana.workspaceId, { name: 'Uber Black', parent_id: uber.id });

    expect(res.statusCode).toBe(422);
    expect(res.json<ErrorBody>().error.code).toBe('BUSINESS_RULE');
    expect(res.json<ErrorBody>().error.details).toEqual([
      { field: 'parent_id', issue: 'max_depth' },
    ]);
    expect(await categoriesNamed(ana.workspaceId, 'Uber Black')).toEqual([]);
  });

  it('pai arquivado: 422 BUSINESS_RULE archived_reference', async () => {
    const ana = await makeRegisteredUser();
    const antiga = await makeCategory({ id: ana.workspaceId }, { name: 'Antiga', archived: true });

    const res = await create(ana, ana.workspaceId, { name: 'Filha', parent_id: antiga.id });

    expect(res.statusCode).toBe(422);
    expect(res.json<ErrorBody>().error.code).toBe('BUSINESS_RULE');
    expect(res.json<ErrorBody>().error.details).toEqual([
      { field: 'parent_id', issue: 'archived_reference' },
    ]);
  });

  it.each([
    ['de outro workspace', 'other'],
    ['inexistente', 'missing'],
  ])('teste 5: parent_id %s: 422 INVALID_REFERENCE', async (_label, kind) => {
    const ana = await makeRegisteredUser();
    const bia = await makeRegisteredUser();
    const parentId =
      kind === 'other' ? (await defaultCategory(bia.workspaceId, 'T')).id : randomUUID();

    const res = await create(ana, ana.workspaceId, { name: 'Uber', parent_id: parentId });

    expect(res.statusCode).toBe(422);
    expect(res.json<ErrorBody>().error.code).toBe('INVALID_REFERENCE');
    expect(res.json<ErrorBody>().error.details).toEqual([
      { field: 'parent_id', issue: 'not_found' },
    ]);
    expect(await categoriesNamed(ana.workspaceId, 'Uber')).toEqual([]);
  });

  it.each([
    ["teste 4: code 'A-1'", { name: 'Pet', code: 'A-1' }, 'code'],
    ['code vazio', { name: 'Pet', code: '' }, 'code'],
    ['code com 9 caracteres', { name: 'Pet', code: 'ABCDEFGHI' }, 'code'],
    ['code com acento', { name: 'Pet', code: 'PÉ' }, 'code'],
    ['code número', { name: 'Pet', code: 12 }, 'code'],
    ['sem nome', { code: 'LK' }, 'name'],
    ['nome vazio', { name: '   ' }, 'name'],
    ['nome com 41 caracteres', { name: 'a'.repeat(41) }, 'name'],
    ['scope desconhecido', { name: 'Pet', scope: 'all' }, 'scope'],
    ['cor inválida', { name: 'Pet', color: 'roxo' }, 'color'],
    ['parent_id que não é UUID', { name: 'Pet', parent_id: 'abc' }, 'parent_id'],
    ['sort_order fracionário', { name: 'Pet', sort_order: 1.5 }, 'sort_order'],
    ['id que não é UUID', { id: 'abc', name: 'Pet' }, 'id'],
    ['archived_at no corpo', { name: 'Pet', archived_at: null }, 'archived_at'],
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

    const first = await create(ana, ana.workspaceId, { id, name: 'Pet' });

    expect(first.statusCode).toBe(201);
    expect(first.json<CategoryBody>().id).toBe(id);
    expect(first.headers.location).toBe(`/v1/workspaces/${ana.workspaceId}/categories/${id}`);

    const again = await create(ana, ana.workspaceId, { id, name: 'Outra' });

    expect(again.statusCode).toBe(409);
    expect(again.json<ErrorBody>().error.code).toBe('DUPLICATE_ID');
  });

  it('editor consegue criar; viewer recebe 403', async () => {
    const ana = await makeRegisteredUser();
    const bia = await makeUser();
    const caio = await makeUser();
    await addMember({ id: ana.workspaceId }, bia, 'editor');
    await addMember({ id: ana.workspaceId }, caio, 'viewer');

    expect((await create(bia, ana.workspaceId, { name: 'Pet' })).statusCode).toBe(201);

    const res = await create(caio, ana.workspaceId, { name: 'Viagem' });
    expect(res.statusCode).toBe(403);
    expect(res.json<ErrorBody>().error.code).toBe('FORBIDDEN');
    expect(await categoriesNamed(ana.workspaceId, 'Viagem')).toEqual([]);
  });

  it('não membro: 404 WORKSPACE_NOT_FOUND', async () => {
    const ana = await makeRegisteredUser();
    const bia = await makeRegisteredUser();

    const res = await create(bia, ana.workspaceId, { name: 'Pet' });

    expect(res.statusCode).toBe(404);
    expect(res.json<ErrorBody>().error.code).toBe('WORKSPACE_NOT_FOUND');
  });

  it('a categoria criada aparece em GET {ws}/categories', async () => {
    const ana = await makeRegisteredUser();
    const created = (
      await create(ana, ana.workspaceId, { code: 'lk', name: 'Pet' })
    ).json<CategoryBody>();

    const res = await app.inject({
      method: 'GET',
      url: `/v1/workspaces/${ana.workspaceId}/categories`,
      headers: await login(ana),
    });

    expect(res.json<{ items: CategoryBody[] }>().items).toContainEqual(created);
  });
});
