import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asAppUser, asOwner, resetDb } from '../../helpers/db.js';
import {
  addMember,
  makeCycle,
  makePerson,
  makeRegisteredUser,
  makeTransaction,
  makeUser,
  type TestRole,
} from '../../helpers/factories.js';
import { agentToken } from '../../helpers/mcp.js';

interface Member {
  user_id: string;
  name: string;
  email: string | null;
  role: string;
  joined_at: string;
}
type User = { id: string };

describe('{ws}/members (BE-181)', () => {
  let app: App;
  let ana: User & { email: string };
  let bia: User & { email: string };
  let leo: User & { email: string };
  let ws: { id: string };

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
    const owner = await makeRegisteredUser({ email: 'ana@exemplo.com' });
    ana = owner;
    ws = { id: owner.workspaceId };
    bia = await makeUser({ email: 'bia@exemplo.com', display_name: 'Bia' });
    leo = await makeUser({ email: 'leo@exemplo.com', display_name: 'Leo' });
    await addMember(ws, bia, 'editor');
    await addMember(ws, leo, 'viewer');
  });
  afterEach(async () => {
    await app.close();
  });

  const url = (userId = '') => `/v1/workspaces/${ws.id}/members${userId && `/${userId}`}`;
  const list = async (user: User) => app.inject({ url: url(), headers: await login(user) });
  const setRole = async (user: User, target: User, role: string) =>
    app.inject({
      method: 'PATCH',
      url: url(target.id),
      headers: await login(user),
      payload: { role },
    });
  const remove = async (user: User, target: User) =>
    app.inject({ method: 'DELETE', url: url(target.id), headers: await login(user) });
  const roles = async () =>
    Object.fromEntries(
      (
        await asOwner<{ user_id: string; role: string }>(
          'SELECT user_id, role::text FROM workspace_members WHERE workspace_id = $1',
          [ws.id],
        )
      ).rows.map((r) => [r.user_id, r.role]),
    );
  const codeOf = (res: { json: () => unknown }) =>
    (res.json() as { error: { code: string } }).error.code;

  it('lista em ordem de entrada; o e-mail só o owner vê', async () => {
    const mine = (await list(ana)).json<{ items: Member[] }>().items;
    expect(mine.map((m) => [m.user_id, m.name, m.email, m.role])).toEqual([
      [ana.id, 'Usuário de teste', 'ana@exemplo.com', 'owner'],
      [bia.id, 'Bia', 'bia@exemplo.com', 'editor'],
      [leo.id, 'Leo', 'leo@exemplo.com', 'viewer'],
    ]);
    expect(Object.keys(mine[0]!).sort()).toEqual([
      'email',
      'joined_at',
      'name',
      'person',
      'role',
      'user_id',
    ]);
    for (const user of [bia, leo]) {
      const res = await list(user);
      expect(res.json<{ items: Member[] }>().items.map((m) => m.email)).toEqual([null, null, null]);
      expect(res.body).not.toContain('@');
    }
    expect((await list(await makeUser())).statusCode).toBe(404);
  });

  it('quem excluiu a conta não aparece', async () => {
    await asOwner('UPDATE users SET deleted_at = now() WHERE id = $1', [leo.id]);
    expect((await list(ana)).json<{ items: Member[] }>().items).toHaveLength(2);
    expect((await setRole(ana, leo, 'editor')).statusCode).toBe(404);
  });

  describe('cada papel tentando cada ação', () => {
    const cases: [TestRole, 'mudar' | 'remover' | 'sair', number][] = [
      ['owner', 'mudar', 200],
      ['owner', 'remover', 204],
      ['owner', 'sair', 409],
      ['editor', 'mudar', 403],
      ['editor', 'remover', 403],
      ['editor', 'sair', 204],
      ['viewer', 'mudar', 403],
      ['viewer', 'remover', 403],
      ['viewer', 'sair', 204],
    ];
    it.each(cases)('%s × %s → %i', async (role, action, status) => {
      const user = { owner: ana, editor: bia, viewer: leo }[role];
      const target = role === 'viewer' ? bia : leo;
      const before = await roles();
      const res =
        action === 'mudar'
          ? await setRole(user, target, 'viewer')
          : await remove(user, action === 'sair' ? user : target);
      expect(res.statusCode, res.body).toBe(status);
      if (status >= 400) expect(await roles()).toEqual(before);
      if (action === 'sair' && status === 204) expect(await roles()).not.toHaveProperty(user.id);
    });

    it('no banco, app_user não tira outra pessoa', async () => {
      await expect(
        asAppUser(bia.id, (c) => c.query('SELECT remove_member($1, $2)', [ws.id, leo.id])),
      ).rejects.toMatchObject({ code: '42501' });
    });
  });

  it('quem não é membro como alvo: 404; papel inválido: 400', async () => {
    const other = await makeUser();
    expect(codeOf(await setRole(ana, other, 'viewer'))).toBe('NOT_FOUND');
    expect(codeOf(await remove(ana, other))).toBe('NOT_FOUND');
    expect((await setRole(ana, bia, 'admin')).statusCode).toBe(400);
  });

  it('removido perde o acesso na requisição seguinte, e o que ele fez fica', async () => {
    const person = await makePerson(ws, { name: 'Bia' });
    await asOwner('UPDATE people SET linked_user_id = $2 WHERE id = $1', [person.id, bia.id]);
    const cycle = await makeCycle(ws, { start_date: '2027-01-01', end_date: '2027-01-31' });
    const entry = await makeTransaction(ws, { cycle });
    await asOwner('UPDATE transactions SET created_by = $2 WHERE id = $1', [entry.id, bia.id]);
    await agentToken(app, bia, ws.id);
    await agentToken(app, ana, ws.id);

    expect((await remove(ana, bia)).statusCode).toBe(204);

    expect(codeOf(await list(bia))).toBe('WORKSPACE_NOT_FOUND');
    const { rows } = await asOwner(
      `SELECT (SELECT linked_user_id FROM people WHERE id = $1) AS linked,
              (SELECT created_by FROM transactions WHERE id = $2) AS author,
              (SELECT array_agg(user_id) FROM agent_grants) AS agents`,
      [person.id, entry.id],
    );
    expect(rows[0]).toEqual({ linked: null, author: bia.id, agents: [ana.id] });
  });

  it('o viewer que sai também se desliga da pessoa', async () => {
    const person = await makePerson(ws, { name: 'Leo' });
    await asOwner('UPDATE people SET linked_user_id = $2 WHERE id = $1', [person.id, leo.id]);
    expect((await remove(leo, leo)).statusCode).toBe(204);
    const { rows } = await asOwner('SELECT linked_user_id FROM people WHERE id = $1', [person.id]);
    expect(rows[0]).toEqual({ linked_user_id: null });
  });

  it('rebaixado a viewer perde os agentes; a editor, não', async () => {
    await agentToken(app, bia, ws.id);
    const active = async () =>
      (await asOwner('SELECT 1 FROM agent_grants WHERE revoked_at IS NULL')).rowCount;
    await setRole(ana, bia, 'editor');
    expect(await active()).toBe(1);
    await setRole(ana, bia, 'viewer');
    expect(await active()).toBe(0);
  });

  describe('sempre sobra um dono', () => {
    it('o único não sai nem se rebaixa: 409 LAST_OWNER', async () => {
      expect(codeOf(await remove(ana, ana))).toBe('LAST_OWNER');
      expect(codeOf(await setRole(ana, ana, 'editor'))).toBe('LAST_OWNER');
      expect((await setRole(ana, ana, 'owner')).statusCode).toBe(200);
      expect((await roles())[ana.id]).toBe('owner');
    });

    it('dono com a conta excluída não conta', async () => {
      await setRole(ana, bia, 'owner');
      await asOwner('UPDATE users SET deleted_at = now() WHERE id = $1', [bia.id]);
      expect(codeOf(await setRole(ana, ana, 'viewer'))).toBe('LAST_OWNER');
    });

    it('passar a posse: promover e depois se rebaixar', async () => {
      expect((await setRole(ana, bia, 'owner')).json()).toMatchObject({
        role: 'owner',
        email: 'bia@exemplo.com',
      });
      const down = await setRole(ana, ana, 'editor');
      expect(down.json()).toMatchObject({ role: 'editor', email: null });
      expect((await setRole(ana, bia, 'viewer')).statusCode).toBe(403);
      expect((await remove(bia, ana)).statusCode).toBe(204);
    });

    it.each(['rebaixar', 'remover', 'sair'])(
      'dois donos ao mesmo tempo (%s): um continua dono',
      async (action) => {
        await setRole(ana, bia, 'owner');
        for (let i = 0; i < 5; i++) {
          const run = (me: User, other: User) =>
            action === 'rebaixar'
              ? setRole(me, other, 'editor')
              : remove(me, action === 'sair' ? me : other);
          const statuses = (await Promise.all([run(ana, bia), run(bia, ana)])).map(
            (r) => r.statusCode,
          );
          expect(statuses.filter((s) => s < 300)).toHaveLength(1);
          const owners = Object.values(await roles()).filter((r) => r === 'owner');
          expect(owners).toHaveLength(1);
          await asOwner(
            `INSERT INTO workspace_members (workspace_id, user_id, role)
             VALUES ($1, $2, 'owner'), ($1, $3, 'owner')
             ON CONFLICT (workspace_id, user_id) DO UPDATE SET role = 'owner'`,
            [ws.id, ana.id, bia.id],
          );
        }
      },
    );
  });

  it('o histórico registra a mudança de papel e a saída, com o nome', async () => {
    await asOwner('DELETE FROM audit_log');
    await setRole(ana, bia, 'viewer');
    await remove(leo, leo);
    const res = await app.inject({
      url: `/v1/workspaces/${ws.id}/audit-log?table=workspace_members`,
      headers: await login(ana),
    });
    expect(res.json()).toMatchObject({
      items: [
        {
          user: { id: leo.id },
          source: 'app',
          changes: [{ action: 'DELETE', row_id: leo.id, item: { name: 'Leo' }, after: null }],
        },
        {
          user: { id: ana.id },
          changes: [
            {
              action: 'UPDATE',
              row_id: bia.id,
              item: { name: 'Bia', user_id: bia.id },
              before: { role: 'editor' },
              after: { role: 'viewer' },
            },
          ],
        },
      ],
    });
  });

  it('num espaço arquivado dá para sair, mas não mudar papéis', async () => {
    await asOwner('UPDATE workspaces SET archived_at = now() WHERE id = $1', [ws.id]);
    expect(codeOf(await setRole(ana, bia, 'viewer'))).toBe('WORKSPACE_ARCHIVED');
    expect((await remove(bia, bia)).statusCode).toBe(204);
    expect((await remove(ana, leo)).statusCode).toBe(204);
  });
});
