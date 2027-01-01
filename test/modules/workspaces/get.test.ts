import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwner, resetDb } from '../../helpers/db.js';
import { addMember, makeRegisteredUser, makeUser } from '../../helpers/factories.js';

interface DetailBody {
  id: string;
  name: string;
  currency: string;
  role: string;
  created_at: string;
  accounts_count: number;
  people_count: number;
  cycles_count: number;
  open_cycle_id: string | null;
}

describe('GET {ws} (BE-021)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  const get = async (user: { id: string }, workspaceId: string) =>
    app.inject({
      method: 'GET',
      url: `/v1/workspaces/${workspaceId}`,
      headers: await login(user),
    });

  it('workspace recém-criado: contadores zerados ("eu" não conta) e open_cycle_id nulo', async () => {
    const ana = await makeRegisteredUser();

    const res = await get(ana, ana.workspaceId);

    expect(res.statusCode).toBe(200);
    const body = res.json<DetailBody>();
    expect(body).toEqual({
      id: ana.workspaceId,
      name: 'Minhas finanças',
      currency: 'BRL',
      role: 'owner',
      archived_at: null,
      created_at: expect.any(String) as string,
      accounts_count: 0,
      people_count: 0,
      cycles_count: 0,
      open_cycle_id: null,
      self_person_name: 'Usuário de teste',
    });
    expect(body.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    const { rows } = await asOwner<{ created_at: Date }>(
      'SELECT created_at FROM workspaces WHERE id = $1',
      [ana.workspaceId],
    );
    expect(body.created_at).toBe(rows[0]!.created_at.toISOString());
  });

  it('conta só contas e pessoas ativas, todos os ciclos, e aponta o ciclo aberto', async () => {
    const ana = await makeRegisteredUser();
    const ws = ana.workspaceId;
    await asOwner(
      `INSERT INTO accounts (workspace_id, name, kind, archived_at)
       VALUES ($1, 'Nubank', 'checking', NULL), ($1, 'Antiga', 'cash', now())`,
      [ws],
    );
    await asOwner(
      `INSERT INTO people (workspace_id, name, archived_at)
       VALUES ($1, 'Bia', NULL), ($1, 'Mãe', NULL), ($1, 'Ex-colega', now())`,
      [ws],
    );
    const { rows } = await asOwner<{ id: string; status: string }>(
      `INSERT INTO cycles (workspace_id, label, reference_month, start_date, end_date, status)
       VALUES ($1, 'out-26', '2026-10-01', '2026-10-01', '2026-10-31', 'closed'),
              ($1, 'nov-26', '2026-11-01', '2026-11-01', '2026-11-30', 'open'),
              ($1, 'dez-26', '2026-12-01', '2026-12-01', '2026-12-31', 'planned')
       RETURNING id, status::text`,
      [ws],
    );
    const open = rows.find((c) => c.status === 'open')!;

    const body = (await get(ana, ws)).json<DetailBody>();

    expect(body).toMatchObject({
      accounts_count: 1,
      people_count: 2,
      cycles_count: 3,
      open_cycle_id: open.id,
    });
  });

  it('com ciclos mas nenhum aberto: open_cycle_id nulo', async () => {
    const ana = await makeRegisteredUser();
    await asOwner(
      `INSERT INTO cycles (workspace_id, label, reference_month, start_date, end_date, status)
       VALUES ($1, 'out-26', '2026-10-01', '2026-10-01', '2026-10-31', 'closed'),
              ($1, 'nov-26', '2026-11-01', '2026-11-01', '2026-11-30', 'planned')`,
      [ana.workspaceId],
    );

    const body = (await get(ana, ana.workspaceId)).json<DetailBody>();

    expect(body).toMatchObject({ cycles_count: 2, open_cycle_id: null });
  });

  it('não conta dados de outro workspace', async () => {
    const ana = await makeRegisteredUser();
    const bia = await makeRegisteredUser();
    await asOwner(
      `INSERT INTO accounts (workspace_id, name, kind) VALUES ($1, 'Itaú', 'checking')`,
      [bia.workspaceId],
    );
    await asOwner(`INSERT INTO people (workspace_id, name) VALUES ($1, 'Carla')`, [
      bia.workspaceId,
    ]);

    const body = (await get(ana, ana.workspaceId)).json<DetailBody>();

    expect(body).toMatchObject({ accounts_count: 0, people_count: 0, cycles_count: 0 });
  });

  it('viewer consegue ler, com o próprio papel', async () => {
    const ana = await makeRegisteredUser();
    const bia = await makeUser();
    await addMember({ id: ana.workspaceId }, bia, 'viewer');

    const res = await get(bia, ana.workspaceId);

    expect(res.statusCode).toBe(200);
    expect(res.json<DetailBody>()).toMatchObject({ id: ana.workspaceId, role: 'viewer' });
  });

  it('não membro: 404 WORKSPACE_NOT_FOUND', async () => {
    const ana = await makeRegisteredUser();
    const bia = await makeRegisteredUser();

    const res = await get(bia, ana.workspaceId);

    expect(res.statusCode).toBe(404);
    expect(res.json<{ error: { code: string } }>().error.code).toBe('WORKSPACE_NOT_FOUND');
  });

  it('workspaceId que não é UUID: 400 VALIDATION_ERROR', async () => {
    const ana = await makeRegisteredUser();

    const res = await get(ana, 'nao-e-uuid');

    expect(res.statusCode).toBe(400);
    expect(res.json<{ error: { code: string } }>().error.code).toBe('VALIDATION_ERROR');
  });

  it('sem token: 401 UNAUTHENTICATED', async () => {
    const ana = await makeRegisteredUser();

    const res = await app.inject({ method: 'GET', url: `/v1/workspaces/${ana.workspaceId}` });

    expect(res.statusCode).toBe(401);
    expect(res.json<{ error: { code: string } }>().error.code).toBe('UNAUTHENTICATED');
  });
});
