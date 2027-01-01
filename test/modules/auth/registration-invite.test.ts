import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { createInvite } from '../../../src/modules/auth/invites.js';
import * as service from '../../../src/modules/auth/service.js';
import { buildTestApp, testEnv } from '../../helpers/app.js';
import { asOwner, resetDb } from '../../helpers/db.js';

const BODY = { email: 'ana@exemplo.com', password: 'uma-senha-longa', display_name: 'Ana' };

interface ErrorBody {
  error: { code: string; message: string; details?: unknown };
}

const users = async () =>
  (await asOwner<{ email: string }>('SELECT email::text FROM users ORDER BY email')).rows.map(
    (u) => u.email,
  );
const invites = async () =>
  (
    await asOwner<{ used: boolean; used_by: string | null; days: number }>(
      `SELECT used_at IS NOT NULL AS used, used_by,
              round(extract(epoch FROM expires_at - now()) / 86400)::int AS days
         FROM signup_invites`,
    )
  ).rows;

describe('cadastro só por convite (BE-145)', () => {
  let app: App;

  const start = async (mode?: string) => {
    app = await buildTestApp({ REGISTRATION_MODE: mode });
    await app.ready();
  };
  const register = (patch: Record<string, unknown> = {}) =>
    app.inject({ method: 'POST', url: '/v1/auth/register', payload: { ...BODY, ...patch } });
  const mode = async () =>
    (await app.inject({ method: 'GET', url: '/v1/auth/registration' })).json<unknown>();

  beforeEach(resetDb);
  afterEach(async () => {
    await app.close();
  });

  it('open: cadastra sem convite, e ignora um código que vier', async () => {
    await start();
    expect(await mode()).toEqual({ mode: 'open' });
    expect((await register()).statusCode).toBe(201);
    expect((await register({ email: 'b@exemplo.com', invite_code: 'x' })).statusCode).toBe(201);
  });

  it('closed: ninguém cadastra, nem com convite', async () => {
    await start('closed');
    expect(await mode()).toEqual({ mode: 'closed' });
    const res = await register({ invite_code: await createInvite(undefined) });
    expect(res.statusCode).toBe(403);
    expect(res.json<ErrorBody>().error.code).toBe('REGISTRATION_NOT_ALLOWED');
    expect(await users()).toEqual([]);
    expect(await invites()).toMatchObject([{ used: false }]);
  });

  it('invite: com convite cadastra, e o convite fica ligado ao usuário', async () => {
    await start('invite');
    expect(await mode()).toEqual({ mode: 'invite' });
    const code = await createInvite(undefined);
    expect(await invites()).toEqual([{ used: false, used_by: null, days: 7 }]);

    const res = await register({ invite_code: ` ${code}\n` });
    expect(res.statusCode).toBe(201);
    const { user } = res.json<{ user: { id: string } }>();
    expect(await invites()).toEqual([{ used: true, used_by: user.id, days: 7 }]);
  });

  it('o código não fica no banco', async () => {
    await start('invite');
    const code = await createInvite(undefined);
    expect(code).toMatch(/^[\w-]{43}$/);
    const { rows } = await asOwner<{ row: string }>('SELECT i::text AS row FROM signup_invites i');
    expect(rows[0]!.row).not.toContain(code);
    expect(rows[0]!.row).not.toContain(Buffer.from(code).toString('hex'));
  });

  it('convite preso a um e-mail serve só para ele, sem diferenciar maiúsculas', async () => {
    await start('invite');
    const code = await createInvite('Ana@Exemplo.com');
    expect((await register({ email: 'b@exemplo.com', invite_code: code })).statusCode).toBe(403);
    expect((await register({ invite_code: code })).statusCode).toBe(201);
  });

  it('ausente, inexistente, usado, vencido e de outro e-mail: a mesma resposta', async () => {
    await start('invite');
    const used = await createInvite(undefined);
    expect((await register({ email: 'z@exemplo.com', invite_code: used })).statusCode).toBe(201);
    const expired = await createInvite(undefined);
    await asOwner('UPDATE signup_invites SET expires_at = now() WHERE used_at IS NULL');
    const other = await createInvite('outra@exemplo.com');

    const answers: object[] = [];
    for (const invite_code of [undefined, '', 'nao-existe', used, expired, other]) {
      const res = await register({ invite_code });
      const { code, message, details } = res.json<ErrorBody>().error;
      answers.push({ status: res.statusCode, code, message, details });
    }
    expect(answers[0]).toMatchObject({ status: 403, code: 'REGISTRATION_NOT_ALLOWED' });
    expect(answers).toEqual(answers.map(() => answers[0]));
    expect(await users()).toEqual(['z@exemplo.com']);
  });

  it('chamadas simultâneas com o mesmo código criam uma conta só', async () => {
    await start('invite');
    const code = await createInvite(undefined);
    const statuses = await Promise.all(
      [1, 2, 3, 4].map(
        async (i) => (await register({ email: `p${i}@exemplo.com`, invite_code: code })).statusCode,
      ),
    );
    expect(statuses.sort()).toEqual([201, 403, 403, 403]);
    expect(await users()).toHaveLength(1);
  });

  it('cadastro que falha não gasta o convite', async () => {
    await start('invite');
    expect((await register({ invite_code: await createInvite(undefined) })).statusCode).toBe(201);
    const code = await createInvite(undefined);

    // E-mail repetido.
    expect((await register({ invite_code: code })).statusCode).toBe(409);
    // Falha depois de criar o usuário.
    const deps = {
      config: app.config,
      accessTokens: { sign: () => Promise.reject(new Error('falha simulada')) },
    };
    const input = { ...BODY, email: 'b@exemplo.com', invite_code: code };
    await expect(service.register(deps, input, undefined, [])).rejects.toThrow('falha simulada');

    expect((await register({ email: 'b@exemplo.com', invite_code: code })).statusCode).toBe(201);
  });

  it('npm run invite: mostra o link, e o código dele cadastra', async () => {
    await start('invite');
    const cli = (...args: string[]) =>
      spawnSync('npx', ['tsx', 'src/modules/auth/invite-cli.ts', ...args], {
        env: { ...process.env, ...testEnv({ CORS_ORIGINS: 'https://app.exemplo.com' }) },
        encoding: 'utf8',
      });
    const { status, stdout } = cli('--email', 'ana@exemplo.com');
    expect(status).toBe(0);
    const code = /^https:\/\/app\.exemplo\.com\/cadastro#convite=([\w-]{43})$/m.exec(stdout)?.[1];
    expect(code).toBeDefined();
    expect((await register({ invite_code: code })).statusCode).toBe(201);

    expect(cli('--email', 'invalido').status).toBe(1);
    expect(await invites()).toHaveLength(1);
  });
});
