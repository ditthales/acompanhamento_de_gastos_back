import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import type { MemoryMailer } from '../../../src/lib/mailer/memory.js';
import { buildTestApp, login as tokenFor, testEnv } from '../../helpers/app.js';
import { parseSetCookie } from '../../helpers/cookies.js';
import { asOwner, resetDb } from '../../helpers/db.js';
import {
  addMember,
  makeCycle,
  makeRegisteredUser,
  makeTransaction,
  makeUser,
  makeWorkspace,
  TEST_PASSWORD,
} from '../../helpers/factories.js';

const EMAIL = 'ana@exemplo.com';

interface ErrorBody {
  error: { code: string; details?: unknown };
}

describe('DELETE /v1/me (BE-150)', () => {
  let app: App;
  let ana: Awaited<ReturnType<typeof makeRegisteredUser>>;
  let ip = 0;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
    ana = await makeRegisteredUser({ email: EMAIL });
  });
  afterEach(async () => {
    await app.close();
  });

  const login = (password = TEST_PASSWORD) =>
    app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: { email: EMAIL, password },
      remoteAddress: `10.7.0.${++ip % 250}`,
    });
  const remove = async (password: string = TEST_PASSWORD) =>
    app.inject({
      method: 'DELETE',
      url: '/v1/me',
      headers: await tokenFor(ana),
      payload: { password },
    });
  const me = async () => app.inject({ url: '/v1/me', headers: await tokenFor(ana) });
  const code = (res: { json: () => unknown }) => (res.json() as ErrorBody).error.code;
  const archived = async () =>
    Object.fromEntries(
      (
        await asOwner<{ id: string; archived: boolean }>(
          'SELECT id, archived_at IS NOT NULL AS archived FROM workspaces',
        )
      ).rows.map((w) => [w.id, w.archived]),
    );
  const deleted = async () =>
    (
      await asOwner<{ deleted: boolean }>(
        'SELECT deleted_at IS NOT NULL AS deleted FROM users WHERE id = $1',
        [ana.id],
      )
    ).rows[0]!.deleted;
  const restore = (...args: string[]) =>
    spawnSync('npx', ['tsx', 'src/modules/auth/restore-user-cli.ts', ...args], {
      env: { ...process.env, ...testEnv() },
      encoding: 'utf8',
    });

  it('senha certa: exclui, arquiva o espaço, avisa por e-mail e nenhum token antigo funciona', async () => {
    const session = await login();
    const refreshToken = parseSetCookie(session.headers['set-cookie']).value;

    const res = await remove();
    expect([res.statusCode, res.body]).toEqual([204, '']);
    expect(parseSetCookie(res.headers['set-cookie'])).toMatchObject({
      name: `refresh_token_${ana.id}`,
      value: '',
      attrs: { path: '/v1/auth' },
    });
    expect(await deleted()).toBe(true);
    expect(await archived()).toEqual({ [ana.workspaceId]: true });

    const access = session.json<{ access_token: string }>().access_token;
    const old = await app.inject({ url: '/v1/me', headers: { authorization: `Bearer ${access}` } });
    expect(old.statusCode).toBe(401);
    const refresh = await app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      headers: { 'x-requested-with': 'fetch' },
      cookies: { refresh_token: refreshToken },
    });
    expect(refresh.statusCode).toBe(401);
    expect((await login()).statusCode).toBe(401);
    expect((await remove()).statusCode).toBe(401);

    await app.outbox.flush();
    const { sent } = app.mailer as MemoryMailer;
    expect(sent.map((m) => [m.to, m.subject])).toEqual([
      [EMAIL, 'Sua conta do Tudo Acertado foi excluída'],
    ]);
    const { rows } = await asOwner<{ until: string }>(
      `SELECT to_char((deleted_at + interval '30 days') AT TIME ZONE timezone, 'DD/MM/YYYY') AS until
         FROM users`,
    );
    expect(sent[0]!.text).toContain(`depois de ${rows[0]!.until}`);
  });

  it('o e-mail continua ocupado', async () => {
    await remove();
    const res = await app.inject({
      method: 'POST',
      url: '/v1/auth/register',
      payload: { email: EMAIL, password: 'uma-senha-longa', display_name: 'Outra' },
    });
    expect([res.statusCode, code(res)]).toEqual([409, 'EMAIL_TAKEN']);
  });

  it('senha errada: 401, nada muda, e a 5ª bloqueia também o login', async () => {
    for (let i = 0; i < 5; i++) {
      const res = await remove('senha-errada');
      expect([res.statusCode, code(res)]).toEqual([401, 'INVALID_CREDENTIALS']);
    }
    expect((await remove()).statusCode).toBe(429);
    expect((await login()).statusCode).toBe(429);
    expect(await deleted()).toBe(false);
    expect(await archived()).toEqual({ [ana.workspaceId]: false });
  });

  it('sem senha: 400; sem login: 401', async () => {
    const res = await app.inject({
      method: 'DELETE',
      url: '/v1/me',
      headers: await tokenFor(ana),
      payload: {},
    });
    expect([res.statusCode, code(res)]).toEqual([400, 'VALIDATION_ERROR']);
    const anon = await app.inject({
      method: 'DELETE',
      url: '/v1/me',
      payload: { password: TEST_PASSWORD },
    });
    expect(anon.statusCode).toBe(401);
  });

  it('membro de um espaço alheio: o espaço e os lançamentos dela continuam lá', async () => {
    const bia = await makeRegisteredUser({ email: 'bia@exemplo.com' });
    const ws = { id: bia.workspaceId };
    await addMember(ws, ana, 'editor');
    const cycle = await makeCycle(ws, { start_date: '2027-01-01', end_date: '2027-01-31' });
    const tx = await makeTransaction(ws, { cycle });
    await asOwner('UPDATE transactions SET created_by = $1', [ana.id]);

    expect((await remove()).statusCode).toBe(204);
    expect(await archived()).toEqual({ [ana.workspaceId]: true, [ws.id]: false });
    const res = await app.inject({
      url: `/v1/workspaces/${ws.id}/transactions/${tx.id}`,
      headers: await tokenFor(bia),
    });
    expect(res.statusCode).toBe(200);
  });

  it('espaço compartilhado sem outro dono: 409 LAST_OWNER, e nada muda', async () => {
    const home = await makeWorkspace(ana, 'Casa');
    const bia = await makeUser();
    await addMember(home, bia, 'editor');

    const res = await remove();
    expect([res.statusCode, code(res)]).toEqual([409, 'LAST_OWNER']);
    expect(res.json<ErrorBody>().error.details).toEqual([
      { issue: 'last_owner', workspace_id: home.id, name: 'Casa' },
    ]);
    expect(await deleted()).toBe(false);
    expect(await archived()).toEqual({ [ana.workspaceId]: false, [home.id]: false });

    // Com outra dona, pode sair, e o espaço continua.
    await asOwner(`UPDATE workspace_members SET role = 'owner' WHERE user_id = $1`, [bia.id]);
    expect((await remove()).statusCode).toBe(204);
    expect(await archived()).toEqual({ [ana.workspaceId]: true, [home.id]: false });
  });

  it('outro dono com a conta excluída não conta como dono', async () => {
    const home = await makeWorkspace(ana, 'Casa');
    const bia = await makeUser();
    const caio = await makeUser();
    await addMember(home, bia, 'owner');
    await addMember(home, caio, 'viewer');
    await asOwner('UPDATE users SET deleted_at = now() WHERE id = $1', [bia.id]);
    expect(code(await remove())).toBe('LAST_OWNER');
  });

  it('restore-user: volta a conta e só os espaços que a exclusão arquivou', async () => {
    const old = await makeWorkspace(ana, 'Antigo');
    await asOwner(`UPDATE workspaces SET archived_at = now() - interval '1 day' WHERE id = $1`, [
      old.id,
    ]);
    await remove();
    // 29 dias depois, mantendo a igualdade que liga o espaço à exclusão.
    await asOwner(
      `WITH u AS (UPDATE users SET deleted_at = deleted_at - interval '29 days')
       UPDATE workspaces SET archived_at = archived_at - interval '29 days'`,
    );

    const { status, stdout } = restore('--email', EMAIL);
    expect(status).toBe(0);
    expect(stdout).toContain('restaurada');
    expect(await archived()).toEqual({ [ana.workspaceId]: false, [old.id]: true });
    expect((await me()).json()).toMatchObject({ default_workspace_id: ana.workspaceId });
    expect((await login()).statusCode).toBe(200);
  });

  it('restore-user: recusa depois de 30 dias, conta ativa e e-mail inválido', async () => {
    expect(restore('--email', EMAIL)).toMatchObject({ status: 1, stdout: '' });
    expect(restore('--email', 'invalido').status).toBe(1);
    await remove();
    await asOwner(`UPDATE users SET deleted_at = now() - interval '30 days 1 minute'`);
    expect(restore('--email', EMAIL).status).toBe(1);
    expect(await deleted()).toBe(true);
  });
});
