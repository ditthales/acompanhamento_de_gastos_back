import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../src/app.js';
import { hashRefreshToken } from '../../src/modules/auth/session.js';
import { buildTestApp } from '../helpers/app.js';
import { parseSetCookie } from '../helpers/cookies.js';
import { asOwner, resetDb } from '../helpers/db.js';
import { makeRegisteredUser, TEST_PASSWORD } from '../helpers/factories.js';

const EMAIL = 'ana@exemplo.com';
const OTHER_EMAIL = 'bia@exemplo.com';

interface ErrorBody {
  error: { code: string; details?: { field?: string; issue: string }[] };
}
interface TokenRow {
  user_id: string;
  family_id: string;
  token_hash: Buffer;
  revoked_at: Date | null;
}

const tokens = async () =>
  (
    await asOwner<TokenRow>(
      `SELECT user_id, family_id, token_hash, revoked_at FROM refresh_tokens ORDER BY created_at, id`,
    )
  ).rows;

const rowOf = async (token: string) =>
  (await tokens()).find((r) => r.token_hash.equals(hashRefreshToken(token)));

describe('POST /v1/auth/logout (BE-014)', () => {
  let app: App;
  let ip = 0;

  beforeEach(async () => {
    await resetDb();
    await makeRegisteredUser({ email: EMAIL });
    app = await buildTestApp();
    // GET /v1/me ainda não existe (BE-015): uma rota autenticada qualquer basta.
    app.get('/__test/me', (req) => ({ id: req.user.id }));
  });

  afterEach(async () => {
    await app.close();
  });

  /** Login de verdade; devolve o refresh token do cookie e o access token. */
  const login = async (email = EMAIL) => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: { email, password: TEST_PASSWORD },
      remoteAddress: `10.4.0.${++ip % 250}`,
    });
    expect(res.statusCode).toBe(200);
    return {
      refresh: parseSetCookie(res.headers['set-cookie']).value,
      access: res.json<{ access_token: string }>().access_token,
    };
  };

  const logout = (
    token: string | undefined,
    payload?: unknown,
    headers: Record<string, string> = { 'x-requested-with': 'fetch' },
  ) =>
    app.inject({
      method: 'POST',
      url: '/v1/auth/logout',
      headers,
      ...(payload === undefined ? {} : { payload: payload as object }),
      ...(token === undefined ? {} : { cookies: { refresh_token: token } }),
    });

  const refresh = (token: string) =>
    app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      headers: { 'x-requested-with': 'fetch' },
      cookies: { refresh_token: token },
    });

  /** 204 sem corpo e `Set-Cookie` que apaga o refresh token (mesmo Path/Domain do login). */
  const expectLoggedOut = (res: Awaited<ReturnType<typeof logout>>) => {
    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');
    const cookie = parseSetCookie(res.headers['set-cookie']);
    expect(cookie.name).toBe('refresh_token');
    expect(cookie.value).toBe('');
    expect(cookie.attrs).toMatchObject({
      'max-age': '0',
      path: '/v1/auth',
      domain: 'localhost',
      httponly: true,
      secure: true,
      samesite: 'Strict',
    });
  };

  it('logout simples: 204, cookie apagado e o refresh antigo passa a dar 401', async () => {
    const { refresh: token } = await login();
    expectLoggedOut(await logout(token));

    expect((await rowOf(token))!.revoked_at).not.toBeNull();
    const res = await refresh(token);
    expect(res.statusCode).toBe(401);
    expect(res.json<ErrorBody>().error.code).toBe('INVALID_REFRESH_TOKEN');
  });

  it('revoga a família inteira: o token já rotacionado também não volta a servir', async () => {
    const { refresh: first } = await login();
    const second = parseSetCookie((await refresh(first)).headers['set-cookie']).value;
    expectLoggedOut(await logout(second));

    const family = (await rowOf(first))!.family_id;
    const rows = (await tokens()).filter((r) => r.family_id === family);
    expect(rows).toHaveLength(2);
    for (const r of rows) expect(r.revoked_at).not.toBeNull();
    expect((await refresh(second)).statusCode).toBe(401);
  });

  it('com all_sessions: revoga as outras sessões do usuário, mas não as de outro usuário', async () => {
    await makeRegisteredUser({ email: OTHER_EMAIL });
    const a = await login();
    const b = await login();
    const other = await login(OTHER_EMAIL);

    expectLoggedOut(await logout(a.refresh, { all_sessions: true }));

    expect((await refresh(a.refresh)).statusCode).toBe(401);
    expect((await refresh(b.refresh)).statusCode).toBe(401);
    expect((await refresh(other.refresh)).statusCode).toBe(200);
  });

  it.each([
    ['sem corpo', undefined],
    ['com all_sessions: false', { all_sessions: false }],
    ['com corpo vazio', {}],
  ])('%s: as outras sessões continuam valendo', async (_name, payload) => {
    const a = await login();
    const b = await login();

    expectLoggedOut(await logout(a.refresh, payload));

    expect((await refresh(a.refresh)).statusCode).toBe(401);
    expect((await refresh(b.refresh)).statusCode).toBe(200);
  });

  it('sem cookie: 204 e nada é revogado (nem com all_sessions)', async () => {
    const { refresh: token } = await login();
    expectLoggedOut(await logout(undefined));
    expectLoggedOut(await logout(undefined, { all_sessions: true }));
    expect((await rowOf(token))!.revoked_at).toBeNull();
    expect((await refresh(token)).statusCode).toBe(200);
  });

  it('cookie desconhecido, vencido ou já revogado: 204', async () => {
    expectLoggedOut(await logout('nao-existe'));

    const { refresh: expired } = await login();
    await asOwner(`UPDATE refresh_tokens SET expires_at = now() - interval '1 day'`);
    expectLoggedOut(await logout(expired));

    const { refresh: token } = await login();
    expectLoggedOut(await logout(token));
    expectLoggedOut(await logout(token));
  });

  it.each([
    ['sem o cabeçalho', {}],
    ['com outro valor', { 'x-requested-with': 'XMLHttpRequest' }],
  ])('X-Requested-With %s: 400 VALIDATION_ERROR, sem revogar', async (_name, headers) => {
    const { refresh: token } = await login();
    const res = await logout(token, undefined, headers);
    expect(res.statusCode).toBe(400);
    const error = res.json<ErrorBody>().error;
    expect(error.code).toBe('VALIDATION_ERROR');
    expect(error.details?.map((d) => d.field)).toContain('x-requested-with');
    expect((await rowOf(token))!.revoked_at).toBeNull();
  });

  it.each([
    ['all_sessions não booleano', { all_sessions: 'sim' }, 'all_sessions'],
    ['campo desconhecido', { everywhere: true }, undefined],
  ])('corpo inválido (%s): 400 VALIDATION_ERROR', async (_name, payload, field) => {
    const { refresh: token } = await login();
    const res = await logout(token, payload);
    expect(res.statusCode).toBe(400);
    const error = res.json<ErrorBody>().error;
    expect(error.code).toBe('VALIDATION_ERROR');
    if (field) expect(error.details?.map((d) => d.field)).toContain(field);
    expect((await rowOf(token))!.revoked_at).toBeNull();
  });

  it('o access token emitido antes do logout continua valendo até vencer (aceito no MVP)', async () => {
    const { refresh: token, access } = await login();
    expectLoggedOut(await logout(token, { all_sessions: true }));

    const res = await app.inject({
      method: 'GET',
      url: '/__test/me',
      headers: { authorization: `Bearer ${access}` },
    });
    expect(res.statusCode).toBe(200);
  });
});
