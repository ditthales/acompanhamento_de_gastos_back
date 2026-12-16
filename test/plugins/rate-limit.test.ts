import type { LightMyRequestResponse } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../src/app.js';
import { GLOBAL_RATE_LIMIT_MAX } from '../../src/plugins/rate-limit.js';
import { buildTestApp, login } from '../helpers/app.js';
import { resetDb } from '../helpers/db.js';
import { makeRegisteredUser, TEST_PASSWORD } from '../helpers/factories.js';

const USER_A = '00000000-0000-4000-8000-00000000000a';
const USER_B = '00000000-0000-4000-8000-00000000000b';

function expectRateLimited(res: LightMyRequestResponse) {
  expect(res.statusCode).toBe(429);
  const body = res.json<{
    error: { code: string; details: { issue: string; seconds: number }[]; request_id: string };
  }>();
  expect(body.error.code).toBe('RATE_LIMITED');
  const seconds = body.error.details[0]?.seconds ?? 0;
  expect(body.error.details).toEqual([{ issue: 'retry_after', seconds }]);
  expect(seconds).toBeGreaterThan(0);
  expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
  expect(body.error.request_id).toBe(res.headers['x-request-id']);
}

describe('limite de requisições (BE-010)', () => {
  let app: App;
  let email: string;

  beforeEach(async () => {
    await resetDb();
    ({ email } = await makeRegisteredUser());
    app = await buildTestApp();
    // Rota protegida qualquer, para o limite global por usuário.
    app.get('/v1/teste', { schema: { summary: 'teste', tags: ['me'] } }, () => ({ ok: true }));
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  const loginAs = (password: string, remoteAddress = '10.0.0.1', as = email) =>
    app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      remoteAddress,
      payload: { email: as, password },
    });

  it('11º login no mesmo minuto do mesmo IP é 429 RATE_LIMITED com Retry-After', async () => {
    for (let i = 1; i <= 10; i++) {
      // Senha certa: o lockout por e-mail não interfere, só o limite por IP conta.
      const res = await loginAs(TEST_PASSWORD);
      expect(res.statusCode, `tentativa ${i}`).toBe(200);
    }
    expectRateLimited(await loginAs(TEST_PASSWORD));

    // Outro IP continua podendo.
    expect((await loginAs(TEST_PASSWORD, '10.0.0.2')).statusCode).toBe(200);
  });

  it('o limite do login conta antes da validação do corpo', async () => {
    for (let i = 0; i < 10; i++) {
      await app.inject({ method: 'POST', url: '/v1/auth/login', payload: {} });
    }
    expectRateLimited(await app.inject({ method: 'POST', url: '/v1/auth/login', payload: {} }));
  });

  it('5 senhas erradas para o mesmo e-mail: a 6ª tentativa (mesmo com a senha certa) é 429', async () => {
    for (let i = 1; i <= 5; i++) {
      // IPs diferentes: quem bloqueia é o lockout por e-mail, não o limite por IP.
      const res = await loginAs('errada', `10.0.1.${i}`);
      expect(res.statusCode, `falha ${i}`).toBe(401);
    }
    const sixth = await loginAs(TEST_PASSWORD, '10.0.1.99', `  ${email.toUpperCase()} `);
    expectRateLimited(sixth);
    // Bloqueio de 15 min.
    expect(Number(sixth.headers['retry-after'])).toBeGreaterThan(14 * 60);
    expect(Number(sixth.headers['retry-after'])).toBeLessThanOrEqual(15 * 60);
  });

  it('login certo zera as falhas seguidas do e-mail', async () => {
    for (let i = 0; i < 4; i++) await loginAs('errada', `10.0.2.${i}`);
    expect((await loginAs(TEST_PASSWORD, '10.0.2.50')).statusCode).toBe(200);
    for (let i = 0; i < 4; i++) await loginAs('errada', `10.0.3.${i}`);
    expect((await loginAs(TEST_PASSWORD, '10.0.3.50')).statusCode).toBe(200);
  });

  it('demais rotas: 300 por minuto por usuário', async () => {
    const asA = await login({ id: USER_A });
    for (let i = 0; i < GLOBAL_RATE_LIMIT_MAX; i++) {
      const res = await app.inject({ method: 'GET', url: '/v1/teste', headers: asA });
      if (res.statusCode !== 200) throw new Error(`requisição ${i + 1}: ${res.statusCode}`);
    }
    expectRateLimited(await app.inject({ method: 'GET', url: '/v1/teste', headers: asA }));

    // Outro usuário, do mesmo IP, tem o próprio limite.
    const asB = await login({ id: USER_B });
    const other = await app.inject({ method: 'GET', url: '/v1/teste', headers: asB });
    expect(other.statusCode).toBe(200);
  });

  it('requisição sem token não gasta o limite de ninguém (401 antes do limite)', async () => {
    for (let i = 0; i < GLOBAL_RATE_LIMIT_MAX + 5; i++) {
      await app.inject({ method: 'GET', url: '/v1/teste' });
    }
    const asA = await login({ id: USER_A });
    expect((await app.inject({ method: 'GET', url: '/v1/teste', headers: asA })).statusCode).toBe(
      200,
    );
  });

  it('/health fica fora do limite', async () => {
    for (let i = 0; i < GLOBAL_RATE_LIMIT_MAX + 5; i++) {
      const res = await app.inject({ method: 'GET', url: '/health' });
      expect(res.statusCode).not.toBe(429);
      expect(res.headers['x-ratelimit-limit']).toBeUndefined();
    }
  });
});

describe('TRUST_PROXY (BE-010)', () => {
  let app: App | undefined;

  afterEach(async () => {
    await app?.close();
  });

  async function hitLogin(trustProxy: string) {
    await resetDb();
    const { email } = await makeRegisteredUser();
    app = await buildTestApp({ TRUST_PROXY: trustProxy });
    await app.ready();
    const statuses: number[] = [];
    // 11 clientes diferentes atrás do mesmo proxy (10.9.9.9).
    for (let i = 1; i <= 11; i++) {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/auth/login',
        remoteAddress: '10.9.9.9',
        headers: { 'x-forwarded-for': `203.0.113.${i}` },
        payload: { email, password: TEST_PASSWORD },
      });
      statuses.push(res.statusCode);
    }
    return statuses;
  }

  it('ligado: o limite por IP usa o X-Forwarded-For', async () => {
    expect(await hitLogin('true')).not.toContain(429);
  });

  it('desligado: todos atrás do proxy dividem o mesmo limite', async () => {
    expect((await hitLogin('false')).at(-1)).toBe(429);
  });
});
