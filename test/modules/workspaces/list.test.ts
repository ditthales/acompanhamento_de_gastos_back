import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwner, resetDb } from '../../helpers/db.js';
import { addMember, makeRegisteredUser, makeUser, makeWorkspace } from '../../helpers/factories.js';

interface ListBody {
  items: { id: string; name: string; currency: string; role: string }[];
}

describe('GET /v1/workspaces (BE-020)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  const list = async (user: { id: string }) =>
    app.inject({ method: 'GET', url: '/v1/workspaces', headers: await login(user) });

  it('usuário recém-cadastrado: o workspace pessoal, como owner', async () => {
    const ana = await makeRegisteredUser();

    const res = await list(ana);

    expect(res.statusCode).toBe(200);
    expect(res.json<ListBody>()).toEqual({
      items: [
        {
          archived_at: null,
          id: ana.workspaceId,
          name: 'Minhas finanças',
          currency: 'BRL',
          role: 'owner',
        },
      ],
    });
  });

  it('membro de um segundo workspace vê os dois, cada um com o seu papel, do mais antigo ao mais novo', async () => {
    const ana = await makeRegisteredUser();
    const bia = await makeRegisteredUser();
    const casa = await makeWorkspace(bia, 'Casa da Bia');
    await addMember(casa, ana, 'editor');

    const body = (await list(ana)).json<ListBody>();

    expect(body.items).toMatchObject([
      { id: ana.workspaceId, name: 'Minhas finanças', currency: 'BRL', role: 'owner' },
      { id: casa.id, name: 'Casa da Bia', currency: 'BRL', role: 'editor' },
    ]);
  });

  it('usuário sem acesso a um workspace não o vê na lista', async () => {
    const ana = await makeRegisteredUser();
    const bia = await makeRegisteredUser();
    await makeWorkspace(bia, 'Só da Bia');

    const body = (await list(ana)).json<ListBody>();

    expect(body.items.map((w) => w.id)).toEqual([ana.workspaceId]);
  });

  it('workspace compartilhado aparece uma vez só, com o papel do usuário', async () => {
    const ana = await makeRegisteredUser();
    const bia = await makeRegisteredUser();
    const casa = await makeWorkspace(bia, 'Casa');
    await addMember(casa, ana, 'viewer');

    const body = (await list(ana)).json<ListBody>();

    expect(body.items.filter((w) => w.id === casa.id)).toMatchObject([
      { id: casa.id, name: 'Casa', currency: 'BRL', role: 'viewer' },
    ]);
  });

  it('workspace arquivado fica de fora', async () => {
    const ana = await makeRegisteredUser();
    const antigo = await makeWorkspace(ana, 'Antigo');
    await asOwner('UPDATE workspaces SET archived_at = now() WHERE id = $1', [antigo.id]);

    const body = (await list(ana)).json<ListBody>();

    expect(body.items.map((w) => w.id)).toEqual([ana.workspaceId]);
  });

  it('usuário sem nenhum workspace: lista vazia', async () => {
    const ana = await makeUser();

    const res = await list(ana);

    expect(res.statusCode).toBe(200);
    expect(res.json<ListBody>()).toEqual({ items: [] });
  });

  it('sem token: 401 UNAUTHENTICATED', async () => {
    const res = await app.inject({ method: 'GET', url: '/v1/workspaces' });

    expect(res.statusCode).toBe(401);
    expect(res.json<{ error: { code: string } }>().error.code).toBe('UNAUTHENTICATED');
  });
});
