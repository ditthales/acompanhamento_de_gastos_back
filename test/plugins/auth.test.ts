import type { LightMyRequestResponse } from 'fastify';
import { SignJWT } from 'jose';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../src/app.js';
import { withUserTx } from '../../src/db/tx.js';
import { JWT_ISSUER, TEST_JWT_SECRET, buildTestApp, login } from '../helpers/app.js';
import { asOwner, resetDb } from '../helpers/db.js';

const USER_ID = '00000000-0000-4000-8000-000000000001';

interface TokenOptions {
  secret?: string;
  issuer?: string;
  expiresIn?: string;
  subject?: string | null;
  claims?: Record<string, unknown>;
}

/** Monta um access token, com cada parte trocável para os casos de erro. */
function token({
  secret = TEST_JWT_SECRET,
  issuer = JWT_ISSUER,
  expiresIn = '15m',
  subject = USER_ID,
  claims = {},
}: TokenOptions = {}) {
  const jwt = new SignJWT(claims)
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(issuer)
    .setIssuedAt()
    .setExpirationTime(expiresIn);
  if (subject !== null) jwt.setSubject(subject);
  return jwt.sign(new TextEncoder().encode(secret));
}

const bearer = async (opts?: TokenOptions) => ({ authorization: `Bearer ${await token(opts)}` });

function expectError(res: LightMyRequestResponse, code: string) {
  expect(res.statusCode).toBe(401);
  expect(res.json<{ error: { code: string } }>().error.code).toBe(code);
}

describe('middleware de autenticação (BE-006)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
    app.get('/__test/me', (req) => ({ id: req.user.id }));
    app.get('/__test/session', (req) => req.user);
    app.get('/__test/public', { config: { public: true } }, () => ({ ok: true }));
    app.get('/__test/db', async (req) =>
      withUserTx(req.user.id, async (tx) => {
        const { rows } = await tx.query<{ id: string }>(
          `SELECT current_setting('app.user_id') AS id`,
        );
        return { id: rows[0]?.id };
      }),
    );
  });

  afterEach(async () => {
    await app.close();
  });

  const get = (url: string, headers: Record<string, string> = {}) =>
    app.inject({ method: 'GET', url, headers });

  it('1. sem cabeçalho → 401 UNAUTHENTICATED', async () => {
    expectError(await get('/__test/me'), 'UNAUTHENTICATED');
  });

  it('2. esquema diferente de Bearer → 401 UNAUTHENTICATED', async () => {
    expectError(
      await get('/__test/me', { authorization: 'Basic dXNlcjpzZW5oYQ==' }),
      'UNAUTHENTICATED',
    );
    expectError(await get('/__test/me', { authorization: 'Bearer' }), 'UNAUTHENTICATED');
    expectError(
      await get('/__test/me', { authorization: 'Bearer abc.def.ghi' }),
      'UNAUTHENTICATED',
    );
  });

  it('3. assinado com outro segredo → 401 UNAUTHENTICATED', async () => {
    const headers = await bearer({ secret: 'outro-segredo-com-pelo-menos-32-caracteres' });
    expectError(await get('/__test/me', headers), 'UNAUTHENTICATED');
  });

  it('3b. alg none → 401 UNAUTHENTICATED', async () => {
    const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const now = Math.floor(Date.now() / 1000);
    const unsigned = `${enc({ alg: 'none', typ: 'JWT' })}.${enc({ sub: USER_ID, iss: JWT_ISSUER, iat: now, exp: now + 600 })}.`;
    expectError(
      await get('/__test/me', { authorization: `Bearer ${unsigned}` }),
      'UNAUTHENTICATED',
    );
  });

  it('4. vencido → 401 TOKEN_EXPIRED', async () => {
    expectError(await get('/__test/me', await bearer({ expiresIn: '-1m' })), 'TOKEN_EXPIRED');
  });

  it('5. iss diferente → 401 UNAUTHENTICATED', async () => {
    expectError(await get('/__test/me', await bearer({ issuer: 'outra-api' })), 'UNAUTHENTICATED');
  });

  it('5b. sem sub → 401 UNAUTHENTICATED', async () => {
    expectError(await get('/__test/me', await bearer({ subject: null })), 'UNAUTHENTICATED');
  });

  it('6. token válido → 200 com o id', async () => {
    const res = await get('/__test/me', await login({ id: USER_ID }));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ id: USER_ID });
  });

  it('6b. token emitido pela própria API sem sessão só leva sub, iat, exp e iss', async () => {
    const jwt = await app.accessTokens.sign(USER_ID);
    const payload = JSON.parse(
      Buffer.from(jwt.split('.')[1] ?? '', 'base64url').toString(),
    ) as Record<string, unknown>;
    expect(Object.keys(payload).sort()).toEqual(['exp', 'iat', 'iss', 'sub']);
    expect((payload.exp as number) - (payload.iat as number)).toBe(15 * 60);
    const res = await get('/__test/me', { authorization: `Bearer ${jwt}` });
    expect(res.json()).toEqual({ id: USER_ID });
  });

  it('6c. com sessão, o token leva também o sid, que chega em request.user (BE-016)', async () => {
    const sid = '00000000-0000-4000-8000-0000000000aa';
    const jwt = await app.accessTokens.sign(USER_ID, sid);
    const payload = JSON.parse(
      Buffer.from(jwt.split('.')[1] ?? '', 'base64url').toString(),
    ) as Record<string, unknown>;
    expect(Object.keys(payload).sort()).toEqual(['exp', 'iat', 'iss', 'sid', 'sub']);
    expect(payload.sid).toBe(sid);
    const res = await get('/__test/session', { authorization: `Bearer ${jwt}` });
    expect(res.json()).toEqual({ id: USER_ID, sessionId: sid });
  });

  it('6d. sid que não é texto → 401 UNAUTHENTICATED', async () => {
    expectError(await get('/__test/me', await bearer({ claims: { sid: 123 } })), 'UNAUTHENTICATED');
  });

  it('7. rota pública sem cabeçalho → 200', async () => {
    const res = await get('/__test/public');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
  });

  it('8. rota nova sem config nasce protegida → 401', async () => {
    app.post('/__test/nova', () => ({ ok: true }));
    expectError(await app.inject({ method: 'POST', url: '/__test/nova' }), 'UNAUTHENTICATED');
  });

  it('rota inexistente continua 404 NOT_FOUND', async () => {
    const res = await get('/nao-existe');
    expect(res.statusCode).toBe(404);
    expect(res.json<{ error: { code: string } }>().error.code).toBe('NOT_FOUND');
  });

  describe('9. usuário excluído', () => {
    let userId: string;

    beforeEach(async () => {
      const { rows } = await asOwner<{ id: string }>(
        `INSERT INTO users (email, display_name) VALUES ('ana@example.com', 'Ana') RETURNING id`,
      );
      userId = rows[0]!.id;
    });

    it('usuário ativo passa por withUserTx', async () => {
      const res = await get('/__test/db', await login({ id: userId }));
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ id: userId });
    });

    it('deleted_at preenchido → 401 UNAUTHENTICATED na primeira consulta', async () => {
      const headers = await login({ id: userId });
      await asOwner(`UPDATE users SET deleted_at = now() WHERE id = $1`, [userId]);
      expectError(await get('/__test/db', headers), 'UNAUTHENTICATED');
    });
  });
});
