import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwner, resetDb } from '../../helpers/db.js';
import {
  addMember,
  makeCategory,
  makeCycle,
  makeRegisteredUser,
  makeTransaction,
  makeUser,
} from '../../helpers/factories.js';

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

describe('PATCH {ws}/categories/{id} (BE-037)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  const patch = async (user: { id: string }, workspaceId: string, id: string, payload: unknown) =>
    app.inject({
      method: 'PATCH',
      url: `/v1/workspaces/${workspaceId}/categories/${id}`,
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

  const dbCategory = async (id: string) => {
    const { rows } = await asOwner<{
      name: string;
      code: string | null;
      scope: string;
      parent_id: string | null;
      color: string | null;
      archived_at: Date | null;
    }>(
      `SELECT name, code, scope::text, parent_id, color, archived_at FROM categories WHERE id = $1`,
      [id],
    );
    return rows[0]!;
  };

  const expectBusinessRule = (
    res: Awaited<ReturnType<typeof patch>>,
    issue: string,
    field: string,
  ) => {
    expect(res.statusCode).toBe(422);
    expect(res.json<ErrorBody>().error.code).toBe('BUSINESS_RULE');
    expect(res.json<ErrorBody>().error.details).toEqual([{ field, issue }]);
  };

  const cycleOf = (ws: { id: string }) =>
    makeCycle(ws, { start_date: '2026-12-05', end_date: '2027-01-04', status: 'open' });

  it('teste 1: renomear: 200 com a categoria inteira; só o nome muda', async () => {
    const ana = await makeRegisteredUser();
    const cf = await defaultCategory(ana.workspaceId, 'CF');

    const res = await patch(ana, ana.workspaceId, cf.id, { name: '  Restaurantes  ' });

    expect(res.statusCode).toBe(200);
    expect(res.json<CategoryBody>()).toEqual({
      id: cf.id,
      parent_id: null,
      code: 'CF',
      name: 'Restaurantes',
      scope: 'expense',
      color: '#E06666',
      sort_order: 7,
      archived_at: null,
    });
    expect(await dbCategory(cf.id)).toMatchObject({ name: 'Restaurantes', code: 'CF' });
  });

  it('troca código (gravado em maiúsculas), cor e sort_order; null apaga código e cor', async () => {
    const ana = await makeRegisteredUser();
    const cf = await defaultCategory(ana.workspaceId, 'CF');

    const res = await patch(ana, ana.workspaceId, cf.id, {
      code: 'rs',
      color: '#CC0000',
      sort_order: 2,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json<CategoryBody>()).toMatchObject({ code: 'RS', color: '#CC0000', sort_order: 2 });

    const cleared = await patch(ana, ana.workspaceId, cf.id, { code: null, color: null });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json<CategoryBody>()).toMatchObject({
      code: null,
      color: null,
      name: 'Comer fora',
    });
  });

  it('{} devolve a categoria como está', async () => {
    const ana = await makeRegisteredUser();
    const t = await defaultCategory(ana.workspaceId, 'T');

    const res = await patch(ana, ana.workspaceId, t.id, {});

    expect(res.statusCode).toBe(200);
    expect(res.json<CategoryBody>()).toMatchObject({ id: t.id, code: 'T', name: 'Transporte' });
  });

  it('teste 2: trocar código para AM (já usado): 409 DUPLICATE_CODE, também em minúsculas', async () => {
    const ana = await makeRegisteredUser();
    const cf = await defaultCategory(ana.workspaceId, 'CF');

    for (const code of ['AM', 'am']) {
      const res = await patch(ana, ana.workspaceId, cf.id, { code });

      expect(res.statusCode).toBe(409);
      expect(res.json<ErrorBody>().error.code).toBe('DUPLICATE_CODE');
      expect(res.json<ErrorBody>().error.details).toEqual([{ field: 'code', issue: 'taken' }]);
    }
    expect((await dbCategory(cf.id)).code).toBe('CF');
  });

  it('código igual ao atual ou ao de uma arquivada: 200', async () => {
    const ana = await makeRegisteredUser();
    const cf = await defaultCategory(ana.workspaceId, 'CF');
    await makeCategory({ id: ana.workspaceId }, { code: 'LK', name: 'Antiga', archived: true });

    expect((await patch(ana, ana.workspaceId, cf.id, { code: 'cf' })).statusCode).toBe(200);
    expect((await patch(ana, ana.workspaceId, cf.id, { code: 'LK' })).statusCode).toBe(200);
  });

  it('teste 3: Comer fora com 1 despesa → income: 422 scope_in_use; → both: 200', async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const cf = await defaultCategory(ana.workspaceId, 'CF');
    await makeTransaction(ws, { cycle: await cycleOf(ws), category_id: cf.id });

    expectBusinessRule(
      await patch(ana, ana.workspaceId, cf.id, { scope: 'income' }),
      'scope_in_use',
      'scope',
    );
    expect((await dbCategory(cf.id)).scope).toBe('expense');

    const both = await patch(ana, ana.workspaceId, cf.id, { scope: 'both' });
    expect(both.statusCode).toBe(200);
    expect(both.json<CategoryBody>().scope).toBe('both');
  });

  it('sentido inverso: Salário com 1 receita → expense: 422 scope_in_use', async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const sal = await defaultCategory(ana.workspaceId, 'SAL');
    await makeTransaction(ws, { cycle: await cycleOf(ws), category_id: sal.id, type: 'income' });

    expectBusinessRule(
      await patch(ana, ana.workspaceId, sal.id, { scope: 'expense' }),
      'scope_in_use',
      'scope',
    );
  });

  it('both → expense com receitas: 422; both → income só com receitas: 200', async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const cat = await makeCategory(ws, { name: 'Misto', scope: 'both' });
    await makeTransaction(ws, { cycle: await cycleOf(ws), category_id: cat.id, type: 'income' });

    expectBusinessRule(
      await patch(ana, ana.workspaceId, cat.id, { scope: 'expense' }),
      'scope_in_use',
      'scope',
    );
    expect((await patch(ana, ana.workspaceId, cat.id, { scope: 'income' })).statusCode).toBe(200);
  });

  it('lançamento excluído não bloqueia a troca de escopo', async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const cf = await defaultCategory(ana.workspaceId, 'CF');
    await makeTransaction(ws, { cycle: await cycleOf(ws), category_id: cf.id, deleted: true });

    const res = await patch(ana, ana.workspaceId, cf.id, { scope: 'income' });

    expect(res.statusCode).toBe(200);
    expect(res.json<CategoryBody>().scope).toBe('income');
  });

  it('teste 4: Transporte (tem filhas) para baixo de Casa: 422 max_depth', async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const transporte = await defaultCategory(ana.workspaceId, 'T');
    const casa = await defaultCategory(ana.workspaceId, 'H');
    await makeCategory(ws, { name: 'Uber', parent_id: transporte.id });

    expectBusinessRule(
      await patch(ana, ana.workspaceId, transporte.id, { parent_id: casa.id }),
      'max_depth',
      'parent_id',
    );
    expect((await dbCategory(transporte.id)).parent_id).toBeNull();
  });

  it('filha arquivada também conta como filha: 422 max_depth', async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const transporte = await defaultCategory(ana.workspaceId, 'T');
    const casa = await defaultCategory(ana.workspaceId, 'H');
    await makeCategory(ws, { name: 'Uber', parent_id: transporte.id, archived: true });

    expectBusinessRule(
      await patch(ana, ana.workspaceId, transporte.id, { parent_id: casa.id }),
      'max_depth',
      'parent_id',
    );
  });

  it('pai que é subcategoria ou a própria categoria: 422 max_depth', async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const transporte = await defaultCategory(ana.workspaceId, 'T');
    const cf = await defaultCategory(ana.workspaceId, 'CF');
    const uber = await makeCategory(ws, { name: 'Uber', parent_id: transporte.id });

    expectBusinessRule(
      await patch(ana, ana.workspaceId, cf.id, { parent_id: uber.id }),
      'max_depth',
      'parent_id',
    );
    expectBusinessRule(
      await patch(ana, ana.workspaceId, cf.id, { parent_id: cf.id }),
      'max_depth',
      'parent_id',
    );
  });

  it('move para baixo de outra (herda a cor do pai) e volta para a raiz com parent_id null', async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const transporte = await defaultCategory(ana.workspaceId, 'T');
    const avulsa = await makeCategory(ws, { name: 'Uber' });

    const moved = await patch(ana, ana.workspaceId, avulsa.id, { parent_id: transporte.id });
    expect(moved.statusCode).toBe(200);
    expect(moved.json<CategoryBody>()).toMatchObject({
      parent_id: transporte.id,
      color: transporte.color,
    });

    const root = await patch(ana, ana.workspaceId, avulsa.id, { parent_id: null });
    expect(root.statusCode).toBe(200);
    expect(root.json<CategoryBody>()).toMatchObject({ parent_id: null, color: null });
  });

  it('subcategoria pode trocar de pai', async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const transporte = await defaultCategory(ana.workspaceId, 'T');
    const casa = await defaultCategory(ana.workspaceId, 'H');
    const uber = await makeCategory(ws, { name: 'Uber', parent_id: transporte.id });

    const res = await patch(ana, ana.workspaceId, uber.id, { parent_id: casa.id });

    expect(res.statusCode).toBe(200);
    expect(res.json<CategoryBody>().parent_id).toBe(casa.id);
  });

  it('novo pai arquivado: 422 archived_reference', async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const antiga = await makeCategory(ws, { name: 'Antiga', archived: true });
    const cf = await defaultCategory(ana.workspaceId, 'CF');

    expectBusinessRule(
      await patch(ana, ana.workspaceId, cf.id, { parent_id: antiga.id }),
      'archived_reference',
      'parent_id',
    );
  });

  it.each([
    ['de outro workspace', 'other'],
    ['inexistente', 'missing'],
  ])('novo pai %s: 422 INVALID_REFERENCE', async (_label, kind) => {
    const ana = await makeRegisteredUser();
    const bia = await makeRegisteredUser();
    const cf = await defaultCategory(ana.workspaceId, 'CF');
    const parentId =
      kind === 'other' ? (await defaultCategory(bia.workspaceId, 'T')).id : randomUUID();

    const res = await patch(ana, ana.workspaceId, cf.id, { parent_id: parentId });

    expect(res.statusCode).toBe(422);
    expect(res.json<ErrorBody>().error.code).toBe('INVALID_REFERENCE');
    expect(res.json<ErrorBody>().error.details).toEqual([
      { field: 'parent_id', issue: 'not_found' },
    ]);
  });

  it('teste 5: desarquivar: 200 com archived_at null', async () => {
    const ana = await makeRegisteredUser();
    const antiga = await makeCategory({ id: ana.workspaceId }, { name: 'Antiga', archived: true });

    const res = await patch(ana, ana.workspaceId, antiga.id, { archived: false });

    expect(res.statusCode).toBe(200);
    expect(res.json<CategoryBody>()).toMatchObject({ id: antiga.id, archived_at: null });
    expect((await dbCategory(antiga.id)).archived_at).toBeNull();
  });

  it('desarquivar com código já usado por outra ativa: 409 DUPLICATE_CODE', async () => {
    const ana = await makeRegisteredUser();
    const antiga = await makeCategory(
      { id: ana.workspaceId },
      { name: 'Comida antiga', code: 'CF', archived: true },
    );

    const res = await patch(ana, ana.workspaceId, antiga.id, { archived: false });

    expect(res.statusCode).toBe(409);
    expect(res.json<ErrorBody>().error.code).toBe('DUPLICATE_CODE');
    expect((await dbCategory(antiga.id)).archived_at).not.toBeNull();

    const renamed = await patch(ana, ana.workspaceId, antiga.id, { archived: false, code: 'CO' });
    expect(renamed.statusCode).toBe(200);
  });

  it('desarquivar subcategoria de pai arquivado: 422 archived_reference; com o pai ativo, 200', async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const pai = await makeCategory(ws, { name: 'Pai', archived: true });
    const filha = await makeCategory(ws, { name: 'Filha', parent_id: pai.id, archived: true });

    expectBusinessRule(
      await patch(ana, ana.workspaceId, filha.id, { archived: false }),
      'archived_reference',
      'parent_id',
    );

    expect((await patch(ana, ana.workspaceId, pai.id, { archived: false })).statusCode).toBe(200);
    expect((await patch(ana, ana.workspaceId, filha.id, { archived: false })).statusCode).toBe(200);
  });

  it('desarquivar subcategoria movendo-a para a raiz: 200 mesmo com o pai antigo arquivado', async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const pai = await makeCategory(ws, { name: 'Pai', archived: true });
    const filha = await makeCategory(ws, { name: 'Filha', parent_id: pai.id, archived: true });

    const res = await patch(ana, ana.workspaceId, filha.id, { archived: false, parent_id: null });

    expect(res.statusCode).toBe(200);
    expect(res.json<CategoryBody>()).toMatchObject({ parent_id: null, archived_at: null });
  });

  it('inexistente ou de outro workspace: 404 NOT_FOUND', async () => {
    const ana = await makeRegisteredUser();
    const bia = await makeRegisteredUser();
    const deBia = await defaultCategory(bia.workspaceId, 'CF');

    for (const id of [randomUUID(), deBia.id]) {
      const res = await patch(ana, ana.workspaceId, id, { name: 'X' });
      expect(res.statusCode).toBe(404);
      expect(res.json<ErrorBody>().error.code).toBe('NOT_FOUND');
    }
    expect((await dbCategory(deBia.id)).name).toBe('Comer fora');
  });

  it.each([
    ['archived: true', { archived: true }, 'archived'],
    ['nome vazio', { name: '  ' }, 'name'],
    ['nome null', { name: null }, 'name'],
    ['code inválido', { code: 'A-1' }, 'code'],
    ['scope null', { scope: null }, 'scope'],
    ['scope desconhecido', { scope: 'all' }, 'scope'],
    ['cor inválida', { color: 'roxo' }, 'color'],
    ['parent_id que não é UUID', { parent_id: 'abc' }, 'parent_id'],
    ['sort_order null', { sort_order: null }, 'sort_order'],
    ['id no corpo', { id: randomUUID() }, 'id'],
    ['archived_at no corpo', { archived_at: null }, 'archived_at'],
  ])('%s: 400 VALIDATION_ERROR', async (_label, payload, field) => {
    const ana = await makeRegisteredUser();
    const cf = await defaultCategory(ana.workspaceId, 'CF');

    const res = await patch(ana, ana.workspaceId, cf.id, payload);

    expect(res.statusCode).toBe(400);
    expect(res.json<ErrorBody>().error.code).toBe('VALIDATION_ERROR');
    expect(res.json<ErrorBody>().error.details?.map((d) => d.field)).toEqual([field]);
  });

  it('id na URL que não é UUID: 400', async () => {
    const ana = await makeRegisteredUser();

    const res = await patch(ana, ana.workspaceId, 'abc', { name: 'X' });

    expect(res.statusCode).toBe(400);
  });

  it('editor consegue editar; viewer recebe 403', async () => {
    const ana = await makeRegisteredUser();
    const bia = await makeUser();
    const caio = await makeUser();
    await addMember({ id: ana.workspaceId }, bia, 'editor');
    await addMember({ id: ana.workspaceId }, caio, 'viewer');
    const cf = await defaultCategory(ana.workspaceId, 'CF');

    expect((await patch(bia, ana.workspaceId, cf.id, { name: 'Restaurantes' })).statusCode).toBe(
      200,
    );

    const res = await patch(caio, ana.workspaceId, cf.id, { name: 'Lanches' });
    expect(res.statusCode).toBe(403);
    expect(res.json<ErrorBody>().error.code).toBe('FORBIDDEN');
    expect((await dbCategory(cf.id)).name).toBe('Restaurantes');
  });

  it('não membro: 404 WORKSPACE_NOT_FOUND', async () => {
    const ana = await makeRegisteredUser();
    const bia = await makeRegisteredUser();
    const cf = await defaultCategory(ana.workspaceId, 'CF');

    const res = await patch(bia, ana.workspaceId, cf.id, { name: 'X' });

    expect(res.statusCode).toBe(404);
    expect(res.json<ErrorBody>().error.code).toBe('WORKSPACE_NOT_FOUND');
  });

  it('a edição aparece em GET {ws}/categories', async () => {
    const ana = await makeRegisteredUser();
    const cf = await defaultCategory(ana.workspaceId, 'CF');
    const edited = (
      await patch(ana, ana.workspaceId, cf.id, { name: 'Restaurantes', code: 'RS' })
    ).json<CategoryBody>();

    const res = await app.inject({
      method: 'GET',
      url: `/v1/workspaces/${ana.workspaceId}/categories`,
      headers: await login(ana),
    });

    expect(res.json<{ items: CategoryBody[] }>().items).toContainEqual(edited);
  });
});
