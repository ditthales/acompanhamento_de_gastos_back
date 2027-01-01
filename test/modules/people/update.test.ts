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

describe('PATCH {ws}/people/{id} (BE-025)', () => {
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
      url: `/v1/workspaces/${workspaceId}/people/${id}`,
      headers: await login(user),
      payload: payload as Record<string, unknown>,
    });

  const insertPerson = async (
    workspaceId: string,
    name: string,
    opts: { notes?: string; archived?: boolean } = {},
  ) => {
    const { rows } = await asOwner<{ id: string }>(
      `INSERT INTO people (workspace_id, name, notes, archived_at)
       VALUES ($1, $2, $3, CASE WHEN $4 THEN now() END) RETURNING id`,
      [workspaceId, name, opts.notes ?? null, opts.archived ?? false],
    );
    return rows[0]!.id;
  };

  const selfId = async (workspaceId: string) => {
    const { rows } = await asOwner<{ id: string }>(
      `SELECT id FROM people WHERE workspace_id = $1 AND is_self`,
      [workspaceId],
    );
    return rows[0]!.id;
  };

  const stored = async (id: string) => {
    const { rows } = await asOwner<{
      name: string;
      notes: string | null;
      archived_at: Date | null;
    }>(`SELECT name, notes, archived_at FROM people WHERE id = $1`, [id]);
    return rows[0];
  };

  it('renomeia: 200 com o nome novo, sem mexer nas notas', async () => {
    const ana = await makeRegisteredUser();
    const id = await insertPerson(ana.workspaceId, 'Parceira', { notes: 'Pix' });

    const res = await patch(ana, ana.workspaceId, id, { name: '  Bia  ' });

    expect(res.statusCode).toBe(200);
    expect(res.json<PersonBody>()).toEqual({
      id,
      name: 'Bia',
      is_self: false,
      notes: 'Pix',
      archived_at: null,
    });
    expect(await stored(id)).toMatchObject({ name: 'Bia', notes: 'Pix' });
  });

  it('exemplo da issue: edita as notas', async () => {
    const ana = await makeRegisteredUser();
    const id = await insertPerson(ana.workspaceId, 'Parceira');

    const res = await patch(ana, ana.workspaceId, id, { notes: 'reembolsa até dia 10' });

    expect(res.statusCode).toBe(200);
    expect(res.json<PersonBody>()).toMatchObject({
      name: 'Parceira',
      notes: 'reembolsa até dia 10',
    });
  });

  it('renomear "eu" é permitido', async () => {
    const ana = await makeRegisteredUser();
    const id = await selfId(ana.workspaceId);

    const res = await patch(ana, ana.workspaceId, id, { name: 'Ana' });

    expect(res.statusCode).toBe(200);
    expect(res.json<PersonBody>()).toMatchObject({ id, name: 'Ana', is_self: true });
  });

  it('notes: null apaga a nota', async () => {
    const ana = await makeRegisteredUser();
    const id = await insertPerson(ana.workspaceId, 'Mãe', { notes: 'Pix na sexta' });

    const res = await patch(ana, ana.workspaceId, id, { notes: null });

    expect(res.statusCode).toBe(200);
    expect(res.json<PersonBody>().notes).toBeNull();
    expect((await stored(id))?.notes).toBeNull();
  });

  it('corpo vazio: 200 com a pessoa como está', async () => {
    const ana = await makeRegisteredUser();
    const id = await insertPerson(ana.workspaceId, 'Mãe', { notes: 'Pix', archived: true });

    const res = await patch(ana, ana.workspaceId, id, {});

    expect(res.statusCode).toBe(200);
    const body = res.json<PersonBody>();
    expect(body).toMatchObject({ id, name: 'Mãe', notes: 'Pix' });
    expect(body.archived_at).not.toBeNull();
  });

  it('desarquiva com archived: false', async () => {
    const ana = await makeRegisteredUser();
    const id = await insertPerson(ana.workspaceId, 'Mãe', { archived: true });

    const res = await patch(ana, ana.workspaceId, id, { archived: false });

    expect(res.statusCode).toBe(200);
    expect(res.json<PersonBody>()).toMatchObject({ id, name: 'Mãe', archived_at: null });
    expect((await stored(id))?.archived_at).toBeNull();
  });

  it('desarquivar com outra ativa de mesmo nome: 409 DUPLICATE_NAME', async () => {
    const ana = await makeRegisteredUser();
    const old = await insertPerson(ana.workspaceId, 'Mãe', { archived: true });
    await insertPerson(ana.workspaceId, 'mãe');

    const res = await patch(ana, ana.workspaceId, old, { archived: false });

    expect(res.statusCode).toBe(409);
    expect(res.json<ErrorBody>().error).toMatchObject({
      code: 'DUPLICATE_NAME',
      details: [{ field: 'name' }],
    });
    expect((await stored(old))?.archived_at).not.toBeNull();
  });

  it('desarquivar e renomear juntos evita o conflito', async () => {
    const ana = await makeRegisteredUser();
    const old = await insertPerson(ana.workspaceId, 'Mãe', { archived: true });
    await insertPerson(ana.workspaceId, 'Mãe');

    const res = await patch(ana, ana.workspaceId, old, { archived: false, name: 'Mãe (antiga)' });

    expect(res.statusCode).toBe(200);
    expect(res.json<PersonBody>()).toMatchObject({ name: 'Mãe (antiga)', archived_at: null });
  });

  it('renomear para o nome de outra ativa (outra caixa): 409 DUPLICATE_NAME', async () => {
    const ana = await makeRegisteredUser();
    await insertPerson(ana.workspaceId, 'Parceira');
    const id = await insertPerson(ana.workspaceId, 'Mãe');

    const res = await patch(ana, ana.workspaceId, id, { name: 'PARCEIRA' });

    expect(res.statusCode).toBe(409);
    expect(res.json<ErrorBody>().error.code).toBe('DUPLICATE_NAME');
  });

  it('mudar só a caixa do próprio nome: 200', async () => {
    const ana = await makeRegisteredUser();
    const id = await insertPerson(ana.workspaceId, 'mãe');

    const res = await patch(ana, ana.workspaceId, id, { name: 'Mãe' });

    expect(res.statusCode).toBe(200);
    expect(res.json<PersonBody>().name).toBe('Mãe');
  });

  it('archived: true dá 400 (arquivar é pelo DELETE)', async () => {
    const ana = await makeRegisteredUser();
    const id = await insertPerson(ana.workspaceId, 'Mãe');

    const res = await patch(ana, ana.workspaceId, id, { archived: true });

    expect(res.statusCode).toBe(400);
    expect(res.json<ErrorBody>().error).toMatchObject({
      code: 'VALIDATION_ERROR',
      details: [{ field: 'archived' }],
    });
    expect((await stored(id))?.archived_at).toBeNull();
  });

  it.each([
    [{ name: '' }, 'name'],
    [{ name: '   ' }, 'name'],
    [{ name: 'x'.repeat(61) }, 'name'],
    [{ name: null }, 'name'],
    [{ notes: 'x'.repeat(501) }, 'notes'],
    [{ is_self: true }, 'is_self'],
  ])('validação: %j → 400 em %s', async (payload, field) => {
    const ana = await makeRegisteredUser();
    const id = await insertPerson(ana.workspaceId, 'Mãe');

    const res = await patch(ana, ana.workspaceId, id, payload);

    expect(res.statusCode).toBe(400);
    const error = res.json<ErrorBody>().error;
    expect(error.code).toBe('VALIDATION_ERROR');
    expect(error.details?.map((d) => d.field)).toContain(field);
  });

  it('id inválido na URL: 400', async () => {
    const ana = await makeRegisteredUser();

    const res = await patch(ana, ana.workspaceId, 'nao-e-uuid', { name: 'X' });

    expect(res.statusCode).toBe(400);
  });

  it('pessoa inexistente: 404 NOT_FOUND (também com corpo vazio)', async () => {
    const ana = await makeRegisteredUser();

    for (const payload of [{ name: 'X' }, {}]) {
      const res = await patch(ana, ana.workspaceId, randomUUID(), payload);
      expect(res.statusCode).toBe(404);
      expect(res.json<ErrorBody>().error.code).toBe('NOT_FOUND');
    }
  });

  it('pessoa de outro workspace: 404 NOT_FOUND e nada muda', async () => {
    const ana = await makeRegisteredUser();
    const bia = await makeRegisteredUser();
    const id = await insertPerson(bia.workspaceId, 'Mãe');

    const res = await patch(ana, ana.workspaceId, id, { name: 'Hackeada' });

    expect(res.statusCode).toBe(404);
    expect(res.json<ErrorBody>().error.code).toBe('NOT_FOUND');
    expect((await stored(id))?.name).toBe('Mãe');
  });

  it('editor consegue editar', async () => {
    const ana = await makeRegisteredUser();
    const bia = await makeUser();
    await addMember({ id: ana.workspaceId }, bia, 'editor');
    const id = await insertPerson(ana.workspaceId, 'Mãe');

    const res = await patch(bia, ana.workspaceId, id, { notes: 'ok' });

    expect(res.statusCode).toBe(200);
    expect(res.json<PersonBody>().notes).toBe('ok');
  });

  it('viewer: 403 FORBIDDEN; não membro: 404 WORKSPACE_NOT_FOUND', async () => {
    const ana = await makeRegisteredUser();
    const bia = await makeUser();
    const caio = await makeUser();
    await addMember({ id: ana.workspaceId }, bia, 'viewer');
    const id = await insertPerson(ana.workspaceId, 'Mãe');

    const asViewer = await patch(bia, ana.workspaceId, id, { name: 'X' });
    expect(asViewer.statusCode).toBe(403);
    expect(asViewer.json<ErrorBody>().error.code).toBe('FORBIDDEN');

    const asStranger = await patch(caio, ana.workspaceId, id, { name: 'X' });
    expect(asStranger.statusCode).toBe(404);
    expect(asStranger.json<ErrorBody>().error.code).toBe('WORKSPACE_NOT_FOUND');

    expect((await stored(id))?.name).toBe('Mãe');
  });

  it('a pessoa desarquivada volta para GET {ws}/people', async () => {
    const ana = await makeRegisteredUser();
    const id = await insertPerson(ana.workspaceId, 'Mãe', { archived: true });

    expect((await patch(ana, ana.workspaceId, id, { archived: false })).statusCode).toBe(200);

    const list = await app.inject({
      method: 'GET',
      url: `/v1/workspaces/${ana.workspaceId}/people`,
      headers: await login(ana),
    });
    expect(list.json<{ items: PersonBody[] }>().items.map((p) => p.id)).toContain(id);
  });
});
