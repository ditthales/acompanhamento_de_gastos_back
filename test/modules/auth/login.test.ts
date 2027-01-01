import { Writable } from 'node:stream';
import { hash } from '@node-rs/argon2';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../../../src/app.js';
import { getPool } from '../../../src/db/pool.js';
import { ARGON, needsRehash, verifyPassword } from '../../../src/lib/password.js';
import { hashRefreshToken } from '../../../src/modules/auth/session.js';
import { buildTestApp, testConfig } from '../../helpers/app.js';
import { parseSetCookie } from '../../helpers/cookies.js';
import { asOwner, resetDb } from '../../helpers/db.js';
import { makeRegisteredUser, makeWorkspace, TEST_PASSWORD } from '../../helpers/factories.js';

const EMAIL = 'ana@exemplo.com';

interface ErrorBody {
  error: {
    code: string;
    message: string;
    details?: { field?: string; issue: string; seconds?: number }[];
    request_id: string;
  };
}
interface SessionBody {
  access_token: string;
  token_type: string;
  expires_in: number;
  user: { id: string; email: string; display_name: string; locale: string; timezone: string };
  default_workspace_id: string | null;
}

/** Corpo de erro sem o `request_id`, que muda a cada requisição. */
const withoutRequestId = (body: ErrorBody) => ({
  ...body,
  error: { ...body.error, request_id: undefined },
});

describe('POST /v1/auth/login (BE-012)', () => {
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

  /** Cada chamada sai de um IP novo, para o limite por IP (10/min) não interferir. */
  const loginAs = (payload: Record<string, unknown>, remoteAddress = `10.1.0.${++ip % 250}`) =>
    app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      headers: { 'user-agent': 'vitest' },
      payload,
      remoteAddress,
    });

  it('caso feliz: 200, cookie de refresh e corpo no formato do exemplo', async () => {
    const res = await loginAs({ email: EMAIL, password: TEST_PASSWORD });
    expect(res.statusCode).toBe(200);

    expect(res.json<SessionBody>()).toEqual({
      access_token: expect.any(String) as string,
      token_type: 'Bearer',
      expires_in: 900,
      user: {
        id: user.id,
        email: EMAIL,
        display_name: 'Usuário de teste',
        locale: 'pt-BR',
        timezone: 'America/Sao_Paulo',
        email_verified_at: null,
        is_demo: false,
      },
      default_workspace_id: user.workspaceId,
    });

    const cookie = parseSetCookie(res.headers['set-cookie']);
    expect(cookie.name).toMatch(/^refresh_token_[0-9a-f-]{36}$/);
    expect(cookie.value).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(cookie.attrs).toMatchObject({
      httponly: true,
      secure: true,
      samesite: 'Strict',
      path: '/v1/auth',
      domain: 'localhost',
      'max-age': '2592000',
    });
    expect(res.body).not.toContain(cookie.value);

    // Só o sha256 do token fica no banco, com o User-Agent e 30 dias de validade.
    const { rows } = await asOwner<{
      user_id: string;
      token_hash: Buffer;
      user_agent: string;
      ttl: number;
    }>(
      `SELECT user_id, token_hash, user_agent,
              extract(epoch FROM expires_at - now())::int AS ttl
         FROM refresh_tokens`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.user_id).toBe(user.id);
    expect(rows[0]!.user_agent).toBe('vitest');
    expect(rows[0]!.token_hash.equals(hashRefreshToken(cookie.value))).toBe(true);
    expect(rows[0]!.ttl).toBeGreaterThan(30 * 24 * 3600 - 60);
  });

  it('o access token devolvido autentica o usuário', async () => {
    const body = (await loginAs({ email: EMAIL, password: TEST_PASSWORD })).json<SessionBody>();
    const me = await app.inject({
      method: 'GET',
      url: '/v1/me',
      headers: { authorization: `Bearer ${body.access_token}` },
    });
    expect(me.statusCode).toBe(200);
    expect(me.json()).toMatchObject({ id: user.id, email: EMAIL });
  });

  it('e-mail com espaços nas pontas e maiúsculas entra', async () => {
    const res = await loginAs({ email: '  Ana@Exemplo.COM ', password: TEST_PASSWORD });
    expect(res.statusCode).toBe(200);
    expect(res.json<SessionBody>().user.email).toBe(EMAIL);
  });

  it('senha errada: 401 INVALID_CREDENTIALS, sem cookie e sem sessão', async () => {
    const res = await loginAs({ email: EMAIL, password: 'senha-errada-123' });
    expect(res.statusCode).toBe(401);
    const body = res.json<ErrorBody>();
    expect(body.error.code).toBe('INVALID_CREDENTIALS');
    expect(body.error.message).toBe('E-mail ou senha incorretos.');
    expect(res.headers['set-cookie']).toBeUndefined();
    const { rows } = await asOwner('SELECT 1 FROM refresh_tokens');
    expect(rows).toHaveLength(0);
  });

  it('e-mail inexistente: mesma resposta da senha errada', async () => {
    const wrong = await loginAs({ email: EMAIL, password: 'senha-errada-123' });
    const missing = await loginAs({ email: 'ninguem@exemplo.com', password: 'senha-errada-123' });
    expect(missing.statusCode).toBe(wrong.statusCode);
    expect(withoutRequestId(missing.json<ErrorBody>())).toEqual(
      withoutRequestId(wrong.json<ErrorBody>()),
    );
    expect(missing.headers['set-cookie']).toBeUndefined();
  });

  it('e-mail malformado também é só 401 (o login não valida o formato)', async () => {
    const res = await loginAs({ email: 'nao-e-email', password: TEST_PASSWORD });
    expect(res.statusCode).toBe(401);
    expect(res.json<ErrorBody>().error.code).toBe('INVALID_CREDENTIALS');
  });

  it(
    'tempo: e-mail inexistente e senha errada levam tempo parecido (diferença < 30%)',
    { timeout: 60_000 },
    async () => {
      // Teste lento: garante que o hash falso (DUMMY_HASH) não seja removido por engano. Sem ele,
      // o e-mail inexistente responde em ~1 ms e a diferença passa de 90%.
      //
      // Tempo de parede oscila no CI (GC, runner com outros processos): com 5 amostras e média,
      // um pico isolado bastava para passar de 30% (issue #105). Por isso: 9 amostras de cada
      // tipo, ordem alternada a cada par (nenhum tipo sempre "primeiro") e mediana, que ignora
      // os picos.
      const SAMPLES = 9;
      const measure = async (email: string) => {
        const start = process.hrtime.bigint();
        const res = await loginAs({ email, password: 'senha-errada-123' });
        expect(res.statusCode).toBe(401);
        return Number(process.hrtime.bigint() - start) / 1e6;
      };
      const median = (xs: number[]) => {
        const sorted = [...xs].sort((x, y) => x - y);
        return sorted[Math.floor(sorted.length / 2)]!;
      };

      // E-mails diferentes a cada tentativa: o bloqueio por e-mail (5 falhas) não entra.
      const others = await Promise.all(
        Array.from({ length: SAMPLES }, (_, i) =>
          makeRegisteredUser({ email: `u${i}@exemplo.com` }),
        ),
      );
      // Aquece os dois caminhos (JIT, pool de conexões, hash falso).
      await measure('aquecimento@exemplo.com');
      await measure(EMAIL);
      const missing: number[] = [];
      const wrong: number[] = [];
      for (let i = 0; i < SAMPLES; i++) {
        const missingEmail = `ninguem-${i}@exemplo.com`;
        if (i % 2 === 0) {
          missing.push(await measure(missingEmail));
          wrong.push(await measure(others[i]!.email));
        } else {
          wrong.push(await measure(others[i]!.email));
          missing.push(await measure(missingEmail));
        }
      }
      const [a, b] = [median(missing), median(wrong)];
      expect(Math.abs(a - b) / Math.max(a, b)).toBeLessThan(0.3);
    },
  );

  it('usuário excluído (deleted_at): 401 INVALID_CREDENTIALS', async () => {
    await asOwner('UPDATE users SET deleted_at = now() WHERE id = $1', [user.id]);
    const res = await loginAs({ email: EMAIL, password: TEST_PASSWORD });
    expect(res.statusCode).toBe(401);
    expect(res.json<ErrorBody>().error.code).toBe('INVALID_CREDENTIALS');
  });

  it('dois logins: duas famílias diferentes, as duas sessões continuam válidas', async () => {
    const first = await loginAs({ email: EMAIL, password: TEST_PASSWORD });
    const second = await loginAs({ email: EMAIL, password: TEST_PASSWORD });
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);

    const tokens = [first, second].map((r) => parseSetCookie(r.headers['set-cookie']).value);
    expect(tokens[0]).not.toBe(tokens[1]);

    const { rows } = await asOwner<{
      family_id: string;
      token_hash: Buffer;
      used_at: Date | null;
      revoked_at: Date | null;
    }>('SELECT family_id, token_hash, used_at, revoked_at FROM refresh_tokens ORDER BY created_at');
    expect(rows).toHaveLength(2);
    expect(rows[0]!.family_id).not.toBe(rows[1]!.family_id);
    for (const [i, row] of rows.entries()) {
      expect(row.token_hash.equals(hashRefreshToken(tokens[i]!))).toBe(true);
      expect(row.used_at).toBeNull();
      expect(row.revoked_at).toBeNull();
    }

    // As duas sessões renovam de fato (BE-013), cada uma na sua família.
    for (const token of tokens) {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/auth/refresh',
        headers: { 'x-requested-with': 'fetch' },
        cookies: { refresh_token: token },
      });
      expect(res.statusCode).toBe(200);
    }
    const after = await asOwner<{ family_id: string; revoked_at: Date | null }>(
      'SELECT family_id, revoked_at FROM refresh_tokens',
    );
    expect(after.rows).toHaveLength(4);
    expect(new Set(after.rows.map((r) => r.family_id)).size).toBe(2);
    expect(after.rows.every((r) => r.revoked_at === null)).toBe(true);
  });

  it('5 falhas seguidas do mesmo e-mail: a 6ª tentativa é 429 com Retry-After', async () => {
    for (let i = 1; i <= 5; i++) {
      const res = await loginAs({ email: EMAIL, password: `errada-${i}` });
      expect(res.statusCode, `falha ${i}`).toBe(401);
    }
    // Mesmo com a senha certa, de outro IP.
    const sixth = await loginAs({ email: EMAIL, password: TEST_PASSWORD });
    expect(sixth.statusCode).toBe(429);
    expect(sixth.json<ErrorBody>().error.code).toBe('RATE_LIMITED');
    expect(Number(sixth.headers['retry-after'])).toBeGreaterThan(14 * 60);
    expect(sixth.headers['set-cookie']).toBeUndefined();
  });

  it('e-mail inexistente também conta para o bloqueio', async () => {
    for (let i = 0; i < 5; i++) {
      await loginAs({ email: 'ninguem@exemplo.com', password: 'x' });
    }
    const res = await loginAs({ email: 'ninguem@exemplo.com', password: 'x' });
    expect(res.statusCode).toBe(429);
  });

  it('hash antigo (timeCost 1): o login refaz o hash com os parâmetros atuais', async () => {
    await resetDb();
    const oldHash = await hash(TEST_PASSWORD, { ...ARGON, timeCost: 1 });
    expect(needsRehash(oldHash)).toBe(true);
    const old = await makeRegisteredUser({ email: EMAIL, passwordHash: oldHash });

    const res = await loginAs({ email: EMAIL, password: TEST_PASSWORD });
    expect(res.statusCode).toBe(200);

    const { rows } = await asOwner<{ password_hash: string }>(
      'SELECT password_hash FROM auth_credentials WHERE user_id = $1',
      [old.id],
    );
    const newHash = rows[0]!.password_hash;
    expect(newHash).not.toBe(oldHash);
    expect(needsRehash(newHash)).toBe(false);
    expect(await verifyPassword(newHash, TEST_PASSWORD)).toBe(true);
    // E o login continua funcionando com o hash novo.
    expect((await loginAs({ email: EMAIL, password: TEST_PASSWORD })).statusCode).toBe(200);
  });

  it('hash atual não é refeito', async () => {
    const before = await asOwner<{ password_hash: string }>(
      'SELECT password_hash FROM auth_credentials',
    );
    await loginAs({ email: EMAIL, password: TEST_PASSWORD });
    const after = await asOwner<{ password_hash: string }>(
      'SELECT password_hash FROM auth_credentials',
    );
    expect(after.rows).toEqual(before.rows);
  });

  it('default_workspace_id: o primeiro workspace owner não arquivado', async () => {
    // Um mais novo, em que também é owner: o padrão continua o primeiro.
    const newer = await makeWorkspace(user, 'Mais novo');
    await asOwner(`UPDATE workspaces SET created_at = now() + interval '1 day' WHERE id = $1`, [
      newer.id,
    ]);
    let res = await loginAs({ email: EMAIL, password: TEST_PASSWORD });
    expect(res.json<SessionBody>().default_workspace_id).toBe(user.workspaceId);

    // Arquivado o primeiro, o padrão passa a ser o outro.
    await asOwner('UPDATE workspaces SET archived_at = now() WHERE id = $1', [user.workspaceId]);
    res = await loginAs({ email: EMAIL, password: TEST_PASSWORD });
    expect(res.json<SessionBody>().default_workspace_id).toBe(newer.id);
  });

  it('o app.user_id da consulta do workspace padrão não vaza para outra transação', async () => {
    await loginAs({ email: EMAIL, password: TEST_PASSWORD });
    // set_config(..., true) vale só na transação: a conexão volta ao pool sem usuário.
    const client = await getPool().connect();
    try {
      const { rows } = await client.query<{ uid: string | null }>(
        `SELECT current_setting('app.user_id', true) AS uid`,
      );
      expect(rows[0]!.uid ?? '').toBe('');
    } finally {
      client.release();
    }
  });

  it.each([
    ['campo extra', { email: EMAIL, password: TEST_PASSWORD, remember: true }, 'remember'],
    ['senha faltando', { email: EMAIL }, 'password'],
    ['senha vazia', { email: EMAIL, password: '' }, 'password'],
    ['senha com 129 caracteres', { email: EMAIL, password: 'a'.repeat(129) }, 'password'],
    ['e-mail com mais de 254', { email: `${'a'.repeat(245)}@exemplo.com`, password: 'x' }, 'email'],
  ])('%s: 400 VALIDATION_ERROR', async (_name, payload, field) => {
    const res = await loginAs(payload);
    expect(res.statusCode).toBe(400);
    const error = res.json<ErrorBody>().error;
    expect(error.code).toBe('VALIDATION_ERROR');
    expect(error.details?.map((d) => d.field)).toContain(field);
  });

  it('11º login no mesmo minuto do mesmo IP: 429', async () => {
    for (let i = 0; i < 10; i++) {
      await loginAs({}, '10.2.0.1');
    }
    const res = await loginAs({ email: EMAIL, password: TEST_PASSWORD }, '10.2.0.1');
    expect(res.statusCode).toBe(429);
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
  });
});

describe('POST /v1/auth/login: logs (BE-012)', () => {
  it('nem a senha nem os tokens aparecem no log, inclusive em falhas', async () => {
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
      const ok = await app.inject({
        method: 'POST',
        url: '/v1/auth/login',
        payload: { email: EMAIL, password: TEST_PASSWORD },
      });
      expect(ok.statusCode).toBe(200);
      const bad = await app.inject({
        method: 'POST',
        url: '/v1/auth/login',
        payload: { email: EMAIL, password: 'outra-senha-que-nao-pode-vazar' },
      });
      expect(bad.statusCode).toBe(401);

      const refresh = parseSetCookie(ok.headers['set-cookie']).value;
      const access = ok.json<SessionBody>().access_token;
      expect(raw).toContain('request completed');
      expect(raw).not.toContain(TEST_PASSWORD);
      expect(raw).not.toContain('outra-senha-que-nao-pode-vazar');
      expect(raw).not.toContain(refresh);
      expect(raw).not.toContain(access);
    } finally {
      await app.close();
    }
  });
});
