import { Writable } from 'node:stream';
import { jwtVerify } from 'jose';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../../../src/app.js';
import { hashRefreshToken } from '../../../src/modules/auth/session.js';
import { buildTestApp, JWT_ISSUER, TEST_JWT_SECRET, testConfig } from '../../helpers/app.js';
import { parseSetCookie } from '../../helpers/cookies.js';
import { asOwner, resetDb } from '../../helpers/db.js';
import { makeRegisteredUser, TEST_PASSWORD } from '../../helpers/factories.js';

const EMAIL = 'ana@exemplo.com';
const DAY = 24 * 3600;

interface ErrorBody {
  error: { code: string; message: string; details?: { field?: string; issue: string }[] };
}
interface RefreshBody {
  access_token: string;
  token_type: string;
  expires_in: number;
}
interface TokenRow {
  family_id: string;
  token_hash: Buffer;
  user_agent: string | null;
  expires_at: Date;
  used_at: Date | null;
  revoked_at: Date | null;
}

/** Todos os refresh tokens, do mais antigo ao mais novo. */
const tokens = async () =>
  (
    await asOwner<TokenRow>(
      `SELECT family_id, token_hash, user_agent, expires_at, used_at, revoked_at
         FROM refresh_tokens ORDER BY created_at, id`,
    )
  ).rows;

/** A linha do refresh token `token`. */
const rowOf = async (token: string) =>
  (await tokens()).find((r) => r.token_hash.equals(hashRefreshToken(token)));

/** "Volta o relógio" de toda a família: o mesmo que avançar o tempo `seconds` segundos. */
const shiftTime = (seconds: number) =>
  asOwner(
    `UPDATE refresh_tokens
        SET expires_at = expires_at - make_interval(secs => $1),
            created_at = created_at - make_interval(secs => $1),
            used_at    = used_at    - make_interval(secs => $1)`,
    [seconds],
  );

describe('POST /v1/auth/refresh (BE-013)', () => {
  let app: App;
  let user: Awaited<ReturnType<typeof makeRegisteredUser>>;
  let ip = 0;

  beforeEach(async () => {
    await resetDb();
    user = await makeRegisteredUser({ email: EMAIL });
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  /** Login de verdade; devolve o refresh token do cookie. */
  const login = async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: { email: EMAIL, password: TEST_PASSWORD },
      remoteAddress: `10.3.0.${++ip % 250}`,
    });
    expect(res.statusCode).toBe(200);
    return parseSetCookie(res.headers['set-cookie']).value;
  };

  const refresh = (
    token: string | undefined,
    headers: Record<string, string> = { 'x-requested-with': 'fetch' },
  ) =>
    app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      headers: { 'user-agent': 'vitest-refresh', ...headers },
      ...(token === undefined ? {} : { cookies: { refresh_token: token } }),
    });

  /** O refresh devolveu 401 INVALID_REFRESH_TOKEN e apagou o cookie. */
  const expectInvalid = (res: Awaited<ReturnType<typeof refresh>>) => {
    expect(res.statusCode).toBe(401);
    expect(res.json<ErrorBody>().error.code).toBe('INVALID_REFRESH_TOKEN');
    expect(res.json<ErrorBody>().error.message).toBe('Sessão inválida. Entre novamente.');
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

  it('caso feliz: 200, cookie novo, access token válido e rotação no banco', async () => {
    const old = await login();
    const res = await refresh(old);
    expect(res.statusCode).toBe(200);

    const body = res.json<RefreshBody>();
    expect(body).toEqual({
      access_token: expect.any(String) as string,
      token_type: 'Bearer',
      expires_in: 900,
    });
    const { payload } = await jwtVerify(
      body.access_token,
      new TextEncoder().encode(TEST_JWT_SECRET),
      { issuer: JWT_ISSUER },
    );
    expect(payload.sub).toBe(user.id);

    const cookie = parseSetCookie(res.headers['set-cookie']);
    expect(cookie.name).toMatch(/^refresh_token_[0-9a-f-]{36}$/);
    expect(cookie.value).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(cookie.value).not.toBe(old);
    expect(cookie.attrs).toMatchObject({
      httponly: true,
      secure: true,
      samesite: 'Strict',
      path: '/v1/auth',
      domain: 'localhost',
    });
    // Max-Age até o vencimento da família (30 dias depois do login).
    expect(Number(cookie.attrs['max-age'])).toBeGreaterThan(30 * DAY - 60);
    expect(res.body).not.toContain(cookie.value);

    const before = (await rowOf(old))!;
    const next = (await rowOf(cookie.value))!;
    expect(before.used_at).not.toBeNull();
    expect(before.revoked_at).toBeNull();
    expect(next.family_id).toBe(before.family_id);
    expect(next.expires_at).toEqual(before.expires_at);
    expect(next.used_at).toBeNull();
    expect(next.user_agent).toBe('vitest-refresh');

    // E o novo também renova.
    expect((await refresh(cookie.value)).statusCode).toBe(200);
  });

  it.each([
    ['sem o cabeçalho', {}],
    ['com outro valor', { 'x-requested-with': 'XMLHttpRequest' }],
  ])('X-Requested-With %s: 400 VALIDATION_ERROR, sem gastar o token', async (_name, headers) => {
    const token = await login();
    const res = await refresh(token, headers);
    expect(res.statusCode).toBe(400);
    const error = res.json<ErrorBody>().error;
    expect(error.code).toBe('VALIDATION_ERROR');
    expect(error.details?.map((d) => d.field)).toContain('x-requested-with');
    expect((await rowOf(token))!.used_at).toBeNull();
  });

  it('reuso fora da tolerância: 401, família inteira revogada e o filho também falha', async () => {
    const first = await login();
    const second = parseSetCookie((await refresh(first)).headers['set-cookie']).value;
    // Uma sessão de outro login (outra família) não é afetada.
    const other = await login();

    await asOwner(`UPDATE refresh_tokens SET used_at = now() - interval '20 seconds'
                    WHERE used_at IS NOT NULL`);
    expectInvalid(await refresh(first));

    // A revogação ficou gravada mesmo com a resposta de erro.
    const family = (await rowOf(first))!.family_id;
    const rows = (await tokens()).filter((r) => r.family_id === family);
    expect(rows).toHaveLength(2);
    for (const r of rows) expect(r.revoked_at).not.toBeNull();

    expectInvalid(await refresh(second));
    expect((await refresh(other)).statusCode).toBe(200);
  });

  it('dois refresh com o mesmo cookie, 2 s de diferença: ambos 200 (irmãos)', async () => {
    const token = await login();
    const a = await refresh(token);
    expect(a.statusCode).toBe(200);
    await asOwner(`UPDATE refresh_tokens SET used_at = now() - interval '2 seconds'
                    WHERE used_at IS NOT NULL`);
    const b = await refresh(token);
    expect(b.statusCode).toBe(200);

    const [ta, tb] = [a, b].map((r) => parseSetCookie(r.headers['set-cookie']).value);
    expect(ta).not.toBe(tb);
    const [orig, ra, rb] = await Promise.all([rowOf(token), rowOf(ta!), rowOf(tb!)]);
    expect(ra!.family_id).toBe(orig!.family_id);
    expect(rb!.family_id).toBe(orig!.family_id);
    expect(rb!.expires_at).toEqual(orig!.expires_at);
    // O used_at não é empurrado para frente: a tolerância conta do primeiro uso.
    expect(Date.now() - orig!.used_at!.getTime()).toBeGreaterThanOrEqual(1500);

    // Os dois irmãos continuam utilizáveis.
    expect((await refresh(ta)).statusCode).toBe(200);
    expect((await refresh(tb)).statusCode).toBe(200);
  });

  it('dois refresh simultâneos com o mesmo cookie: ambos 200', async () => {
    const token = await login();
    const [a, b] = await Promise.all([refresh(token), refresh(token)]);
    expect([a.statusCode, b.statusCode]).toEqual([200, 200]);
    expect((await tokens()).every((r) => r.revoked_at === null)).toBe(true);
  });

  it('irmão também tem detecção de reuso própria', async () => {
    const token = await login();
    await refresh(token);
    const sibling = parseSetCookie((await refresh(token)).headers['set-cookie']).value;
    expect((await refresh(sibling)).statusCode).toBe(200);
    await asOwner(`UPDATE refresh_tokens SET used_at = now() - interval '20 seconds'
                    WHERE used_at IS NOT NULL`);
    expectInvalid(await refresh(sibling));
    expect((await tokens()).every((r) => r.revoked_at !== null)).toBe(true);
  });

  it('token vencido: 401 e cookie apagado (Max-Age=0), sem revogar a família', async () => {
    const token = await login();
    await asOwner(`UPDATE refresh_tokens SET expires_at = now() - interval '1 second'`);
    expectInvalid(await refresh(token));
    expect((await rowOf(token))!.revoked_at).toBeNull();
  });

  it('token revogado (como depois do logout): 401', async () => {
    const token = await login();
    await asOwner('UPDATE refresh_tokens SET revoked_at = now()');
    expectInvalid(await refresh(token));
  });

  it('sem cookie: 401 e cookie apagado', async () => {
    expectInvalid(await refresh(undefined));
  });

  it('cookie desconhecido: 401', async () => {
    await login();
    expectInvalid(await refresh('nao-existe-esse-token'));
  });

  it('usuário excluído: 401, mesmo com o token válido', async () => {
    const token = await login();
    await asOwner('UPDATE users SET deleted_at = now() WHERE id = $1', [user.id]);
    expectInvalid(await refresh(token));
  });

  it('a sessão termina 30 dias depois do login, mesmo renovando', async () => {
    let token = await login();
    const { expires_at: loginExpiry } = (await rowOf(token))!;

    await shiftTime(29 * DAY);
    let res = await refresh(token);
    expect(res.statusCode).toBe(200);
    token = parseSetCookie(res.headers['set-cookie']).value;
    // O vencimento é herdado: não ganhou mais 30 dias.
    const row = (await rowOf(token))!;
    expect(row.expires_at.getTime()).toBe(loginExpiry.getTime() - 29 * DAY * 1000);
    expect(Number(parseSetCookie(res.headers['set-cookie']).attrs['max-age'])).toBeLessThan(
      DAY + 60,
    );

    await shiftTime(2 * DAY);
    res = await refresh(token);
    expectInvalid(res);
  });
});

describe('POST /v1/auth/refresh: logs (BE-013)', () => {
  it('nem o refresh antigo nem o novo nem o access token aparecem no log', async () => {
    await resetDb();
    await makeRegisteredUser({ email: EMAIL });
    let raw = '';
    const stream = new Writable({
      write(chunk: Buffer, _enc, cb) {
        raw += chunk.toString();
        cb();
      },
    });
    const app = await buildApp(testConfig({ LOG_LEVEL: 'trace' }), { logStream: stream });
    try {
      const login = await app.inject({
        method: 'POST',
        url: '/v1/auth/login',
        payload: { email: EMAIL, password: TEST_PASSWORD },
      });
      const old = parseSetCookie(login.headers['set-cookie']).value;
      const res = await app.inject({
        method: 'POST',
        url: '/v1/auth/refresh',
        headers: { 'x-requested-with': 'fetch' },
        cookies: { refresh_token: old },
      });
      expect(res.statusCode).toBe(200);
      const fresh = parseSetCookie(res.headers['set-cookie']).value;
      expect(raw).toContain('request completed');
      expect(raw).not.toContain(old);
      expect(raw).not.toContain(fresh);
      expect(raw).not.toContain(res.json<RefreshBody>().access_token);
    } finally {
      await app.close();
    }
  });
});
