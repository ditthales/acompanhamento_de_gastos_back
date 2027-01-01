import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwner, resetDb } from '../../helpers/db.js';
import { addMember, makeRegisteredUser, makeUser, type TestRole } from '../../helpers/factories.js';

interface ErrorBody {
  error: { code: string; details?: unknown };
}

describe('PATCH {ws} (BE-022)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  const patch = async (user: { id: string }, workspaceId: string, payload: unknown) =>
    app.inject({
      method: 'PATCH',
      url: `/v1/workspaces/${workspaceId}`,
      headers: await login(user),
      payload: payload as object,
    });

  const nameInDb = async (workspaceId: string) => {
    const { rows } = await asOwner<{ name: string; updated_at: Date; created_at: Date }>(
      'SELECT name, updated_at, created_at FROM workspaces WHERE id = $1',
      [workspaceId],
    );
    return rows[0]!;
  };

  it('owner renomeia: 200 com o resumo e GET {ws} mostra o nome novo', async () => {
    const ana = await makeRegisteredUser();
    const before = await nameInDb(ana.workspaceId);

    const res = await patch(ana, ana.workspaceId, { name: 'Finanças da casa' });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      id: ana.workspaceId,
      name: 'Finanças da casa',
      currency: 'BRL',
      role: 'owner',
      archived_at: null,
    });
    const get = await app.inject({
      method: 'GET',
      url: `/v1/workspaces/${ana.workspaceId}`,
      headers: await login(ana),
    });
    expect(get.json<{ name: string }>().name).toBe('Finanças da casa');
    const after = await nameInDb(ana.workspaceId);
    expect(after.updated_at.getTime()).toBeGreaterThanOrEqual(before.updated_at.getTime());
  });

  it('tira espaços das pontas do nome', async () => {
    const ana = await makeRegisteredUser();

    const res = await patch(ana, ana.workspaceId, { name: '  Casa  ' });

    expect(res.statusCode).toBe(200);
    expect(res.json<{ name: string }>().name).toBe('Casa');
    expect((await nameInDb(ana.workspaceId)).name).toBe('Casa');
  });

  it.each<TestRole>(['editor', 'viewer'])('%s: 403 FORBIDDEN e o nome não muda', async (role) => {
    const ana = await makeRegisteredUser();
    const bia = await makeUser();
    await addMember({ id: ana.workspaceId }, bia, role);

    const res = await patch(bia, ana.workspaceId, { name: 'Invadido' });

    expect(res.statusCode).toBe(403);
    expect(res.json<ErrorBody>().error.code).toBe('FORBIDDEN');
    expect((await nameInDb(ana.workspaceId)).name).toBe('Minhas finanças');
  });

  it('não membro: 404 WORKSPACE_NOT_FOUND', async () => {
    const ana = await makeRegisteredUser();
    const bia = await makeRegisteredUser();

    const res = await patch(bia, ana.workspaceId, { name: 'Invadido' });

    expect(res.statusCode).toBe(404);
    expect(res.json<ErrorBody>().error.code).toBe('WORKSPACE_NOT_FOUND');
  });

  it.each([
    ['currency', { currency: 'USD' }],
    ['currency junto com name', { name: 'Casa', currency: 'USD' }],
    ['name vazio', { name: '' }],
    ['name só com espaços', { name: '   ' }],
    ['name com mais de 80 caracteres', { name: 'x'.repeat(81) }],
    ['name que não é string', { name: 42 }],
    ['corpo sem name', {}],
  ])('%s: 400 VALIDATION_ERROR e o nome não muda', async (_label, payload) => {
    const ana = await makeRegisteredUser();

    const res = await patch(ana, ana.workspaceId, payload);

    expect(res.statusCode).toBe(400);
    expect(res.json<ErrorBody>().error.code).toBe('VALIDATION_ERROR');
    expect((await nameInDb(ana.workspaceId)).name).toBe('Minhas finanças');
  });

  it('aceita nome com exatamente 80 caracteres', async () => {
    const ana = await makeRegisteredUser();

    const res = await patch(ana, ana.workspaceId, { name: 'x'.repeat(80) });

    expect(res.statusCode).toBe(200);
  });

  it('sem token: 401 UNAUTHENTICATED', async () => {
    const ana = await makeRegisteredUser();

    const res = await app.inject({
      method: 'PATCH',
      url: `/v1/workspaces/${ana.workspaceId}`,
      payload: { name: 'Casa' },
    });

    expect(res.statusCode).toBe(401);
    expect(res.json<ErrorBody>().error.code).toBe('UNAUTHENTICATED');
  });
});
