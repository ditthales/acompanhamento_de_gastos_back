import { hash } from '@node-rs/argon2';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { ARGON, hashPassword } from '../../../src/lib/password.js';
import { buildTestApp, login as tokenFor } from '../../helpers/app.js';
import { asOwner, resetDb } from '../../helpers/db.js';
import { makeRegisteredUser, TEST_PASSWORD } from '../../helpers/factories.js';

const EMAIL = 'ana@exemplo.com';
const NEW_PASSWORD = 'outra-senha-secreta-456';

interface ErrorBody {
  error: { code: string };
}

/**
 * BE-132: a senha é conferida sem conexão do banco. O hash do usuário é lento de propósito (bem
 * mais que os 100 ms de espera), para dar tempo de agir enquanto a conferência roda.
 */
describe('Senha conferida fora da transação (BE-132)', () => {
  let app: App;
  let ana: Awaited<ReturnType<typeof makeRegisteredUser>>;
  let slowHash: string;

  beforeEach(async () => {
    await resetDb();
    slowHash ??= await hash(TEST_PASSWORD, { ...ARGON, timeCost: 80 });
    ana = await makeRegisteredUser({ email: EMAIL, passwordHash: slowHash });
    app = await buildTestApp({ DB_POOL_SIZE: '1' });
  });

  afterEach(async () => {
    await app.close();
  });

  /** Dispara a requisição e espera ela chegar à conferência da senha. */
  const start = async (send: () => PromiseLike<{ statusCode: number; json: <T>() => T }>) => {
    const state = { done: false };
    const response = Promise.resolve(send()).finally(() => (state.done = true));
    await new Promise((resolve) => setTimeout(resolve, 100));
    return { response, state };
  };

  const login = (password = TEST_PASSWORD, email = EMAIL) =>
    app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email, password } });

  const changePassword = async () => {
    const headers = await tokenFor(ana);
    return start(() =>
      app.inject({
        method: 'PATCH',
        url: '/v1/me',
        headers,
        payload: { current_password: TEST_PASSWORD, new_password: NEW_PASSWORD },
      }),
    );
  };

  const storedHash = async () =>
    (
      await asOwner<{ password_hash: string }>(
        'SELECT password_hash FROM auth_credentials WHERE user_id = $1',
        [ana.id],
      )
    ).rows[0]!.password_hash;

  const sessions = async () => (await asOwner('SELECT 1 FROM refresh_tokens')).rows.length;

  it('pool de 1: /health responde enquanto o login confere a senha', async () => {
    const { response, state } = await start(() => login());

    const health = await app.inject({ method: 'GET', url: '/health' });

    expect(health.statusCode).toBe(200);
    expect(state.done).toBe(false);
    expect((await response).statusCode).toBe(200);
  });

  it('pool de 1: /health responde enquanto a troca de senha confere a atual', async () => {
    const { response, state } = await changePassword();

    const health = await app.inject({ method: 'GET', url: '/health' });

    expect(health.statusCode).toBe(200);
    expect(state.done).toBe(false);
    expect((await response).statusCode).toBe(200);
  });

  it('login: senha trocada no meio dá 401, sem sessão', async () => {
    const { response } = await start(() => login());
    const other = await hashPassword(NEW_PASSWORD);
    await asOwner('UPDATE auth_credentials SET password_hash = $1 WHERE user_id = $2', [
      other,
      ana.id,
    ]);

    const res = await response;

    expect(res.statusCode).toBe(401);
    expect(res.json<ErrorBody>().error.code).toBe('INVALID_CREDENTIALS');
    expect(await sessions()).toBe(0);
    // O rehash do login não passa por cima da senha nova.
    expect(await storedHash()).toBe(other);
  });

  it('login: usuário excluído no meio dá 401, sem sessão', async () => {
    const { response } = await start(() => login());
    await asOwner('UPDATE users SET deleted_at = now() WHERE id = $1', [ana.id]);

    const res = await response;

    expect(res.statusCode).toBe(401);
    expect(res.json<ErrorBody>().error.code).toBe('INVALID_CREDENTIALS');
    expect(await sessions()).toBe(0);
  });

  it('troca de senha: outra troca no meio dá 401 e a primeira a gravar vale', async () => {
    const { response } = await changePassword();
    const other = await hashPassword('a-senha-que-chegou-antes');
    await asOwner('UPDATE auth_credentials SET password_hash = $1 WHERE user_id = $2', [
      other,
      ana.id,
    ]);

    const res = await response;

    expect(res.statusCode).toBe(401);
    expect(res.json<ErrorBody>().error.code).toBe('INVALID_CREDENTIALS');
    expect(await storedHash()).toBe(other);
  });

  it('tentativas ao mesmo tempo não furam o bloqueio: 5 erradas e o resto é 429', async () => {
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        app.inject({
          method: 'POST',
          url: '/v1/auth/login',
          payload: { email: 'ninguem@exemplo.com', password: `errada-${i}` },
          remoteAddress: `10.9.0.${i + 1}`,
        }),
      ),
    );

    const codes = results.map((r) => r.statusCode).sort();
    expect(codes).toEqual([401, 401, 401, 401, 401, 429, 429, 429, 429, 429]);
  });
});
