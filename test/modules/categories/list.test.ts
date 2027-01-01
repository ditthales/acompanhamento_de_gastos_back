import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwner, resetDb } from '../../helpers/db.js';
import { addMember, makeCategory, makeRegisteredUser, makeUser } from '../../helpers/factories.js';

interface CategoryItem {
  id: string;
  parent_id: string | null;
  code: string | null;
  name: string;
  scope: string;
  color: string | null;
  sort_order: number;
  archived_at: string | null;
}

describe('GET {ws}/categories (BE-035)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  const list = async (user: { id: string }, workspaceId: string, query = '') =>
    app.inject({
      method: 'GET',
      url: `/v1/workspaces/${workspaceId}/categories${query}`,
      headers: await login(user),
    });

  const items = async (user: { id: string }, workspaceId: string, query = '') => {
    const res = await list(user, workspaceId, query);
    expect(res.statusCode).toBe(200);
    return res.json<{ items: CategoryItem[] }>().items;
  };

  const codes = (categories: CategoryItem[]) => categories.map((c) => c.code);

  /** Arquiva todas as categorias padrão, para o teste trabalhar só com as que criar. */
  const archiveDefaults = (workspaceId: string) =>
    asOwner('UPDATE categories SET archived_at = now() WHERE workspace_id = $1', [workspaceId]);

  it('workspace novo: as 14 categorias padrão na ordem 1..14', async () => {
    const ana = await makeRegisteredUser();

    const cats = await items(ana, ana.workspaceId);

    expect(cats.map((c) => c.sort_order)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);
    expect(codes(cats)).toEqual([
      'A',
      'H',
      'S',
      'P',
      'L',
      'T',
      'CF',
      'AM',
      'I',
      'D',
      'CA',
      'OO',
      'SAL',
      'RE',
    ]);
    const { id, ...comerFora } = cats.find((c) => c.code === 'CF')!;
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(comerFora).toEqual({
      parent_id: null,
      code: 'CF',
      name: 'Comer fora',
      scope: 'expense',
      color: '#E06666',
      sort_order: 7,
      archived_at: null,
    });
  });

  it('scope=expense traz expense e both, não income; scope=income traz income e both', async () => {
    const ana = await makeRegisteredUser();
    await makeCategory(
      { id: ana.workspaceId },
      { code: 'X', name: 'Ajustes', scope: 'both', sort_order: 20 },
    );

    const despesas = await items(ana, ana.workspaceId, '?scope=expense');
    const receitas = await items(ana, ana.workspaceId, '?scope=income');

    expect(despesas.map((c) => c.scope)).not.toContain('income');
    expect(codes(despesas)).toEqual([
      'A',
      'H',
      'S',
      'P',
      'L',
      'T',
      'CF',
      'AM',
      'I',
      'D',
      'CA',
      'OO',
      'X',
    ]);
    expect(codes(receitas)).toEqual(['SAL', 'RE', 'X']);
  });

  it('scope=both ou inválido: 400 VALIDATION_ERROR apontando scope', async () => {
    const ana = await makeRegisteredUser();

    for (const query of ['?scope=both', '?scope=xpto']) {
      const res = await list(ana, ana.workspaceId, query);

      expect(res.statusCode).toBe(400);
      const { error } = res.json<{ error: { code: string; details: { field: string }[] } }>();
      expect(error.code).toBe('VALIDATION_ERROR');
      expect(error.details.map((d) => d.field).join(',')).toContain('scope');
    }
  });

  it('subcategoria sem cor devolve a cor do pai; com cor própria, a dela', async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    await archiveDefaults(ana.workspaceId);
    const transporte = await makeCategory(ws, {
      code: 'TR',
      name: 'Transporte',
      color: '#F6B26B',
      sort_order: 6,
    });
    await makeCategory(ws, {
      code: 'TG',
      name: 'Gasolina',
      parent_id: transporte.id,
      sort_order: 0,
    });
    await makeCategory(ws, {
      code: 'TU',
      name: 'Uber',
      parent_id: transporte.id,
      color: '#000000',
      sort_order: 1,
    });

    const cats = await items(ana, ana.workspaceId);

    expect(cats.map((c) => [c.name, c.parent_id, c.color])).toEqual([
      ['Gasolina', transporte.id, '#F6B26B'],
      ['Uber', transporte.id, '#000000'],
      ['Transporte', null, '#F6B26B'],
    ]);
  });

  it('subcategoria e pai sem cor: color null', async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    await archiveDefaults(ana.workspaceId);
    const pai = await makeCategory(ws, { name: 'Pai' });
    await makeCategory(ws, { name: 'Filha', parent_id: pai.id, sort_order: 1 });

    expect((await items(ana, ana.workspaceId)).map((c) => c.color)).toEqual([null, null]);
  });

  it('ordena por sort_order e depois por nome, sem diferenciar maiúsculas', async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    await archiveDefaults(ana.workspaceId);
    await makeCategory(ws, { name: 'Zeta', sort_order: 1 });
    await makeCategory(ws, { name: 'mercado', sort_order: 2 });
    await makeCategory(ws, { name: 'Lazer', sort_order: 2 });
    await makeCategory(ws, { name: 'Casa', sort_order: 0 });

    expect((await items(ana, ana.workspaceId)).map((c) => c.name)).toEqual([
      'Casa',
      'Zeta',
      'Lazer',
      'mercado',
    ]);
  });

  it('arquivadas ficam fora por padrão e entram com include_archived=true', async () => {
    const ana = await makeRegisteredUser();
    const antiga = await makeCategory(
      { id: ana.workspaceId },
      { code: 'OLD', name: 'Antiga', sort_order: 99, archived: true },
    );

    const padrao = await items(ana, ana.workspaceId);
    const falso = await items(ana, ana.workspaceId, '?include_archived=false');
    const todas = await items(ana, ana.workspaceId, '?include_archived=true');

    expect(codes(padrao)).not.toContain('OLD');
    expect(falso).toEqual(padrao);
    expect(todas).toHaveLength(15);
    const { rows } = await asOwner<{ archived_at: Date }>(
      'SELECT archived_at FROM categories WHERE id = $1',
      [antiga.id],
    );
    expect(todas.at(-1)).toMatchObject({
      code: 'OLD',
      archived_at: rows[0]!.archived_at.toISOString(),
    });
  });

  it('scope combinado com include_archived', async () => {
    const ana = await makeRegisteredUser();
    await makeCategory(
      { id: ana.workspaceId },
      { code: 'BON', name: 'Bônus', scope: 'income', sort_order: 15, archived: true },
    );

    expect(codes(await items(ana, ana.workspaceId, '?scope=income'))).toEqual(['SAL', 'RE']);
    expect(codes(await items(ana, ana.workspaceId, '?scope=income&include_archived=true'))).toEqual(
      ['SAL', 'RE', 'BON'],
    );
  });

  it('include_archived=talvez e parâmetro desconhecido: 400 VALIDATION_ERROR', async () => {
    const ana = await makeRegisteredUser();

    for (const query of ['?include_archived=talvez', '?foo=1']) {
      const res = await list(ana, ana.workspaceId, query);

      expect(res.statusCode).toBe(400);
      expect(res.json<{ error: { code: string } }>().error.code).toBe('VALIDATION_ERROR');
    }
  });

  it('não lista categorias de outro workspace', async () => {
    const ana = await makeRegisteredUser();
    const bia = await makeRegisteredUser();
    await makeCategory({ id: bia.workspaceId }, { code: 'BIA', name: 'Da Bia' });

    const cats = await items(ana, ana.workspaceId);

    expect(cats).toHaveLength(14);
    expect(codes(cats)).not.toContain('BIA');
  });

  it('viewer consegue listar', async () => {
    const ana = await makeRegisteredUser();
    const bia = await makeUser();
    await addMember({ id: ana.workspaceId }, bia, 'viewer');

    expect(await items(bia, ana.workspaceId)).toHaveLength(14);
  });

  it('não membro: 404 WORKSPACE_NOT_FOUND', async () => {
    const ana = await makeRegisteredUser();
    const bia = await makeRegisteredUser();

    const res = await list(bia, ana.workspaceId);

    expect(res.statusCode).toBe(404);
    expect(res.json<{ error: { code: string } }>().error.code).toBe('WORKSPACE_NOT_FOUND');
  });

  it('sem token: 401 UNAUTHENTICATED', async () => {
    const ana = await makeRegisteredUser();

    const res = await app.inject({
      method: 'GET',
      url: `/v1/workspaces/${ana.workspaceId}/categories`,
    });

    expect(res.statusCode).toBe(401);
    expect(res.json<{ error: { code: string } }>().error.code).toBe('UNAUTHENTICATED');
  });
});
