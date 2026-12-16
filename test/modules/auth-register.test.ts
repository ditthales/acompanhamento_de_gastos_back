import { Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../../src/app.js';
import { withUserTx } from '../../src/db/tx.js';
import { ARGON, needsRehash, verifyPassword } from '../../src/lib/password.js';
import * as service from '../../src/modules/auth/service.js';
import { hashRefreshToken } from '../../src/modules/auth/session.js';
import { buildTestApp, testConfig } from '../helpers/app.js';
import { parseSetCookie } from '../helpers/cookies.js';
import { asOwner, resetDb } from '../helpers/db.js';

const PASSWORD = 'uma-senha-longa';
const BODY = { email: 'ana@exemplo.com', password: PASSWORD, display_name: 'Ana' };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

interface ErrorBody {
  error: { code: string; details?: { field?: string; issue: string }[] };
}
interface SessionBody {
  access_token: string;
  token_type: string;
  expires_in: number;
  user: { id: string; email: string; display_name: string; locale: string; timezone: string };
  default_workspace_id: string;
}

/** Linhas, como app_owner (sem RLS), de cada tabela que o cadastro toca. */
async function counts(): Promise<Record<string, number>> {
  const { rows } = await asOwner<Record<string, number>>(
    `SELECT (SELECT count(*)::int FROM users)             AS users,
            (SELECT count(*)::int FROM auth_credentials)  AS auth_credentials,
            (SELECT count(*)::int FROM workspaces)        AS workspaces,
            (SELECT count(*)::int FROM workspace_members) AS workspace_members,
            (SELECT count(*)::int FROM people)            AS people,
            (SELECT count(*)::int FROM categories)        AS categories,
            (SELECT count(*)::int FROM refresh_tokens)    AS refresh_tokens`,
  );
  return rows[0]!;
}

const EMPTY = {
  users: 0,
  auth_credentials: 0,
  workspaces: 0,
  workspace_members: 0,
  people: 0,
  categories: 0,
  refresh_tokens: 0,
};

describe('POST /v1/auth/register (BE-011)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  const register = (payload: Record<string, unknown> = BODY, remoteAddress?: string) =>
    app.inject({
      method: 'POST',
      url: '/v1/auth/register',
      headers: { 'user-agent': 'vitest' },
      payload,
      ...(remoteAddress ? { remoteAddress } : {}),
    });

  it('caso feliz: 201, cookie de refresh e corpo no formato do exemplo', async () => {
    const res = await register();
    expect(res.statusCode).toBe(201);

    const body = res.json<SessionBody>();
    expect(body).toEqual({
      access_token: expect.any(String) as string,
      token_type: 'Bearer',
      expires_in: 900,
      user: {
        id: expect.stringMatching(UUID) as string,
        email: 'ana@exemplo.com',
        display_name: 'Ana',
        locale: 'pt-BR',
        timezone: 'America/Sao_Paulo',
      },
      default_workspace_id: expect.stringMatching(UUID) as string,
    });

    const setCookie = res.headers['set-cookie'];
    expect(typeof setCookie).toBe('string');
    const cookie = parseSetCookie(setCookie);
    expect(cookie.name).toBe('refresh_token');
    expect(cookie.value).toMatch(/^[A-Za-z0-9_-]{43}$/); // 32 bytes em base64url
    expect(cookie.attrs).toMatchObject({
      httponly: true,
      secure: true,
      samesite: 'Strict',
      path: '/v1/auth',
      domain: 'localhost',
      'max-age': '2592000',
    });
    // O refresh token nunca vai no corpo.
    expect(res.body).not.toContain(cookie.value);
  });

  it('o refresh token do cadastro renova a sessão (BE-013)', async () => {
    const res = await register();
    const token = parseSetCookie(res.headers['set-cookie']).value;
    const refreshed = await app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      headers: { 'x-requested-with': 'fetch' },
      cookies: { refresh_token: token },
    });
    expect(refreshed.statusCode).toBe(200);
    expect(parseSetCookie(refreshed.headers['set-cookie']).value).not.toBe(token);
  });

  it('caso feliz cria usuário, workspace, membro owner, pessoa "eu", 14 categorias e 1 refresh token', async () => {
    const res = await register();
    const body = res.json<SessionBody>();
    const userId = body.user.id;
    const wsId = body.default_workspace_id;

    expect(await counts()).toEqual({
      users: 1,
      auth_credentials: 1,
      workspaces: 1,
      workspace_members: 1,
      people: 1,
      categories: 14,
      refresh_tokens: 1,
    });

    const member = await asOwner(
      'SELECT workspace_id, user_id, role FROM workspace_members WHERE user_id = $1',
      [userId],
    );
    expect(member.rows).toEqual([{ workspace_id: wsId, user_id: userId, role: 'owner' }]);

    const person = await asOwner('SELECT workspace_id, name, is_self FROM people');
    expect(person.rows).toEqual([{ workspace_id: wsId, name: 'Ana', is_self: true }]);

    const cookie = parseSetCookie(res.headers['set-cookie']);
    const token = await asOwner<{
      user_id: string;
      token_hash: Buffer;
      user_agent: string;
      ttl: number;
      used_at: null;
      revoked_at: null;
    }>(
      `SELECT user_id, token_hash, user_agent, used_at, revoked_at,
              extract(epoch FROM expires_at - now())::int AS ttl
         FROM refresh_tokens`,
    );
    const row = token.rows[0]!;
    expect(row.user_id).toBe(userId);
    expect(row.user_agent).toBe('vitest');
    expect(row.used_at).toBeNull();
    expect(row.revoked_at).toBeNull();
    // Só o sha256 do token fica no banco.
    expect(row.token_hash.equals(hashRefreshToken(cookie.value))).toBe(true);
    expect(row.ttl).toBeGreaterThan(30 * 24 * 3600 - 60);
    expect(row.ttl).toBeLessThanOrEqual(30 * 24 * 3600);
  });

  it('o access token devolvido autentica o usuário criado', async () => {
    // GET /v1/me é do BE-015: aqui, uma rota protegida que lê o usuário via withUserTx, que é o
    // que o /v1/me vai fazer.
    await app.close();
    app = await buildTestApp();
    app.get('/v1/teste-me', { schema: { summary: 'teste', tags: ['me'] } }, (req) =>
      withUserTx(req.user.id, async (tx) => {
        const { rows } = await tx.query('SELECT id, email::text FROM users WHERE id = $1', [
          req.user.id,
        ]);
        return rows[0] as unknown;
      }),
    );

    const body = (await register()).json<SessionBody>();
    const me = await app.inject({
      method: 'GET',
      url: '/v1/teste-me',
      headers: { authorization: `Bearer ${body.access_token}` },
    });
    expect(me.statusCode).toBe(200);
    expect(me.json()).toEqual({ id: body.user.id, email: 'ana@exemplo.com' });
  });

  it('e-mail é normalizado: espaços nas pontas e maiúsculas', async () => {
    const res = await register({ ...BODY, email: '  Ana@Exemplo.COM ' });
    expect(res.statusCode).toBe(201);
    expect(res.json<SessionBody>().user.email).toBe('ana@exemplo.com');
    const { rows } = await asOwner('SELECT email::text FROM users');
    expect(rows).toEqual([{ email: 'ana@exemplo.com' }]);
  });

  it('e-mail repetido com maiúsculas diferentes: 409 EMAIL_TAKEN e nenhuma linha nova', async () => {
    expect((await register()).statusCode).toBe(201);
    const before = await counts();

    const res = await register({ ...BODY, email: 'ANA@exemplo.com', display_name: 'Outra' });
    expect(res.statusCode).toBe(409);
    expect(res.json<ErrorBody>().error).toMatchObject({
      code: 'EMAIL_TAKEN',
      details: [{ field: 'email', issue: 'taken' }],
    });
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(await counts()).toEqual(before);
  });

  it('senha com 9 caracteres: 400 com details[0].field = password', async () => {
    const res = await register({ ...BODY, password: '123456789' });
    expect(res.statusCode).toBe(400);
    const error = res.json<ErrorBody>().error;
    expect(error.code).toBe('VALIDATION_ERROR');
    expect(error.details?.[0]?.field).toBe('password');
    expect(await counts()).toEqual(EMPTY);
  });

  it('senha com 10 e com 128 caracteres passa; com 129, não', async () => {
    expect((await register({ ...BODY, password: 'a'.repeat(10) })).statusCode).toBe(201);
    const long = await register({ ...BODY, email: 'b@exemplo.com', password: 'a'.repeat(128) });
    expect(long.statusCode).toBe(201);
    const tooLong = await register({ ...BODY, email: 'c@b.com', password: 'a'.repeat(129) });
    expect(tooLong.statusCode).toBe(400);
    expect(tooLong.json<ErrorBody>().error.details?.[0]?.field).toBe('password');
  });

  it.each([
    ['e-mail inválido', { email: 'nao-e-email' }, 'email'],
    ['e-mail com mais de 254 caracteres', { email: `${'a'.repeat(245)}@exemplo.com` }, 'email'],
    ['display_name vazio', { display_name: '' }, 'display_name'],
    ['display_name com espaço na ponta', { display_name: ' Ana' }, 'display_name'],
    ['display_name com 81 caracteres', { display_name: 'a'.repeat(81) }, 'display_name'],
    ['senha que não é string', { password: 1234567890 }, 'password'],
  ])('%s: 400 VALIDATION_ERROR', async (_name, patch, field) => {
    const res = await register({ ...BODY, ...patch });
    expect(res.statusCode).toBe(400);
    const error = res.json<ErrorBody>().error;
    expect(error.code).toBe('VALIDATION_ERROR');
    expect(error.details?.map((d) => d.field)).toContain(field);
    expect(await counts()).toEqual(EMPTY);
  });

  it('campo faltando: 400 com issue required', async () => {
    const res = await register({ email: BODY.email, password: PASSWORD });
    expect(res.statusCode).toBe(400);
    expect(res.json<ErrorBody>().error.details).toContainEqual({
      field: 'display_name',
      issue: 'required',
    });
  });

  it('campo extra (role: admin): 400', async () => {
    const res = await register({ ...BODY, role: 'admin' });
    expect(res.statusCode).toBe(400);
    expect(res.json<ErrorBody>().error.details).toContainEqual({
      field: 'role',
      issue: 'unknown field',
    });
    expect(await counts()).toEqual(EMPTY);
  });

  it('a senha é gravada só como hash argon2id com os parâmetros da OWASP', async () => {
    await register();
    const { rows } = await asOwner<{ password_hash: string }>(
      'SELECT password_hash FROM auth_credentials',
    );
    const hash = rows[0]!.password_hash;
    expect(hash.startsWith(`$argon2id$v=19$m=${ARGON.memoryCost},t=2,p=1$`)).toBe(true);
    expect(hash).not.toContain(PASSWORD);
    expect(needsRehash(hash)).toBe(false);
    expect(await verifyPassword(hash, PASSWORD)).toBe(true);
    expect(await verifyPassword(hash, 'outra-senha-qualquer')).toBe(false);
  });

  it('falha depois do bootstrap_user não deixa usuário pela metade', async () => {
    await app.ready(); // inicializa o pool
    const deps = {
      config: app.config,
      accessTokens: {
        sign: () => Promise.reject(new Error('falha simulada ao assinar o token')),
      },
    };
    await expect(service.register(deps, BODY, 'vitest')).rejects.toThrow('falha simulada');
    expect(await counts()).toEqual(EMPTY);

    // E o e-mail continua livre.
    expect((await register()).statusCode).toBe(201);
  });

  it('11º cadastro no mesmo minuto do mesmo IP: 429 RATE_LIMITED', async () => {
    for (let i = 0; i < 10; i++) {
      // Corpo inválido: o limite conta antes da validação (e não gasta argon2).
      const res = await register({}, '10.0.0.7');
      expect(res.statusCode).toBe(400);
    }
    const res = await register(BODY, '10.0.0.7');
    expect(res.statusCode).toBe(429);
    expect(res.json<ErrorBody>().error.code).toBe('RATE_LIMITED');
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
    // Outro IP continua passando.
    expect((await register(BODY, '10.0.0.8')).statusCode).toBe(201);
  });
});

describe('POST /v1/auth/register: logs (BE-011)', () => {
  it('a senha não aparece no log', async () => {
    await resetDb();
    let raw = '';
    const stream = new Writable({
      write(chunk: Buffer, _enc, cb) {
        raw += chunk.toString();
        cb();
      },
    });
    const app = await buildApp(testConfig({ LOG_LEVEL: 'trace' }), { logStream: stream });
    try {
      const ok = await app.inject({ method: 'POST', url: '/v1/auth/register', payload: BODY });
      expect(ok.statusCode).toBe(201);
      // Também num erro de validação de outro campo, com a senha no corpo.
      const bad = await app.inject({
        method: 'POST',
        url: '/v1/auth/register',
        payload: { ...BODY, email: 'invalido' },
      });
      expect(bad.statusCode).toBe(400);

      const refresh = parseSetCookie(ok.headers['set-cookie']).value;
      const access = ok.json<SessionBody>().access_token;
      expect(raw).toContain('request completed');
      expect(raw).not.toContain(PASSWORD);
      expect(raw).not.toContain(refresh);
      expect(raw).not.toContain(access);
    } finally {
      await app.close();
    }
  });
});
