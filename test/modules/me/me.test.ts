import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwner, resetDb } from '../../helpers/db.js';
import { addMember, makeRegisteredUser, makeUser, makeWorkspace } from '../../helpers/factories.js';

interface MeBody {
  id: string;
  email: string;
  display_name: string;
  locale: string;
  timezone: string;
  workspaces: { id: string; name: string; currency: string; role: string }[];
  default_workspace_id: string | null;
}

describe('GET /v1/me (BE-015)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  const getMe = async (user: { id: string }) =>
    app.inject({ method: 'GET', url: '/v1/me', headers: await login(user) });

  it('usuário com 1 workspace: perfil, o workspace pessoal e o default', async () => {
    const ana = await makeRegisteredUser({ email: 'ana@exemplo.com' });

    const res = await getMe(ana);

    expect(res.statusCode).toBe(200);
    expect(res.json<MeBody>()).toEqual({
      id: ana.id,
      email: 'ana@exemplo.com',
      display_name: 'Usuário de teste',
      locale: 'pt-BR',
      timezone: 'America/Sao_Paulo',
      email_verified_at: null,
      is_demo: false,
      workspaces: [
        {
          id: ana.workspaceId,
          name: 'Minhas finanças',
          currency: 'BRL',
          role: 'owner',
          archived_at: null,
        },
      ],
      default_workspace_id: ana.workspaceId,
    });
  });

  it('convidado como viewer num segundo workspace vê os dois, cada um com o seu papel', async () => {
    const ana = await makeRegisteredUser({ email: 'ana@exemplo.com' });
    const bia = await makeRegisteredUser({ email: 'bia@exemplo.com' });
    const casa = await makeWorkspace(bia, 'Casa da Bia');
    await addMember(casa, ana, 'viewer');

    const body = (await getMe(ana)).json<MeBody>();

    expect(body.workspaces).toMatchObject([
      { id: ana.workspaceId, name: 'Minhas finanças', currency: 'BRL', role: 'owner' },
      { id: casa.id, name: 'Casa da Bia', currency: 'BRL', role: 'viewer' },
    ]);
    // O default continua sendo o workspace em que ela é owner.
    expect(body.default_workspace_id).toBe(ana.workspaceId);
  });

  it('só devolve workspaces em que o usuário é membro', async () => {
    const ana = await makeRegisteredUser();
    const bia = await makeRegisteredUser();
    await makeWorkspace(bia, 'Só da Bia');

    const body = (await getMe(ana)).json<MeBody>();

    expect(body.workspaces.map((w) => w.id)).toEqual([ana.workspaceId]);
  });

  it('a lista de membros de um workspace compartilhado não vaza para o usuário', async () => {
    // Ana e Bia no mesmo workspace: Ana vê o workspace uma vez, com o papel dela.
    const ana = await makeRegisteredUser();
    const bia = await makeRegisteredUser();
    const casa = await makeWorkspace(bia, 'Casa');
    await addMember(casa, ana, 'editor');

    const body = (await getMe(ana)).json<MeBody>();

    expect(body.workspaces.filter((w) => w.id === casa.id)).toMatchObject([
      { id: casa.id, name: 'Casa', currency: 'BRL', role: 'editor' },
    ]);
  });

  it('workspace arquivado fica de fora', async () => {
    const ana = await makeRegisteredUser();
    const antigo = await makeWorkspace(ana, 'Antigo');
    await asOwner('UPDATE workspaces SET archived_at = now() WHERE id = $1', [antigo.id]);

    const body = (await getMe(ana)).json<MeBody>();

    expect(body.workspaces.map((w) => w.id)).toEqual([ana.workspaceId]);
  });

  it('sem workspace em que seja owner, o default é o mais antigo dos outros (BE-180)', async () => {
    const ana = await makeUser({ email: 'ana@exemplo.com', display_name: 'Ana' });
    const bia = await makeUser();
    const casa = await makeWorkspace(bia, 'Casa');
    await addMember(casa, ana, 'viewer');

    const body = (await getMe(ana)).json<MeBody>();

    expect(body.workspaces).toMatchObject([
      { id: casa.id, name: 'Casa', currency: 'BRL', role: 'viewer' },
    ]);
    expect(body.default_workspace_id).toBe(casa.id);
  });

  it('sem nenhum workspace, default_workspace_id é null', async () => {
    const body = (await getMe(await makeUser())).json<MeBody>();

    expect(body).toMatchObject({ workspaces: [], default_workspace_id: null });
  });

  it('sem token: 401 UNAUTHENTICATED', async () => {
    const res = await app.inject({ method: 'GET', url: '/v1/me' });

    expect(res.statusCode).toBe(401);
    expect(res.json<{ error: { code: string } }>().error.code).toBe('UNAUTHENTICATED');
  });

  it('usuário excluído: 401 UNAUTHENTICATED, mesmo com token válido', async () => {
    const ana = await makeRegisteredUser();
    await asOwner('UPDATE users SET deleted_at = now() WHERE id = $1', [ana.id]);

    const res = await getMe(ana);

    expect(res.statusCode).toBe(401);
    expect(res.json<{ error: { code: string } }>().error.code).toBe('UNAUTHENTICATED');
  });
});
