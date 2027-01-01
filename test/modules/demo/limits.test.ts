import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { App } from '../../../src/app.js';
import type { MemoryMailer } from '../../../src/lib/mailer/memory.js';
import * as passwordReset from '../../../src/modules/auth/password-reset.js';
import { buildTestApp } from '../../helpers/app.js';
import { parseSetCookie } from '../../helpers/cookies.js';
import { asOwner, resetDb } from '../../helpers/db.js';
import { makeRegisteredUser, TEST_PASSWORD } from '../../helpers/factories.js';
import { FakeAuthenticator } from '../../helpers/passkey.js';
import { makeDevice } from '../../helpers/push.js';

const DEMO = 'demo@exemplo.com';
const OTHER = 'ana@exemplo.com';

interface Session {
  access_token: string;
  user: { is_demo: boolean };
  default_workspace_id: string;
}

describe('o que a conta de demonstração não muda (BE-193)', () => {
  let app: App;
  let mailer: MemoryMailer;
  let ip = 0;

  beforeEach(async () => {
    await resetDb();
    await makeRegisteredUser({ email: DEMO });
    await makeRegisteredUser({ email: OTHER });
    await asOwner('UPDATE users SET is_demo = true WHERE email = $1', [DEMO]);
    app = await buildTestApp();
    await app.ready();
    mailer = app.mailer as MemoryMailer;
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
  });

  const enter = async (email: string) => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: { email, password: TEST_PASSWORD },
      remoteAddress: `10.9.0.${++ip}`,
    });
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json<Session>();
    return {
      body,
      ws: `/v1/workspaces/${body.default_workspace_id}`,
      headers: { authorization: `Bearer ${body.access_token}` },
      cookie: parseSetCookie(res.headers['set-cookie']).value,
    };
  };
  const refresh = async (cookie: string) =>
    (
      await app.inject({
        method: 'POST',
        url: '/v1/auth/refresh',
        headers: { 'x-requested-with': 'fetch' },
        cookies: { refresh_token: cookie },
      })
    ).statusCode;
  const count = async (table: string) =>
    (await asOwner<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]!.n;

  const BLOCKED: [string, 'PATCH' | 'DELETE' | 'POST' | 'PUT', (ws: string) => string, object?][] =
    [
      ['mudar o nome', 'PATCH', () => '/v1/me', { display_name: 'Outra' }],
      [
        'trocar a senha',
        'PATCH',
        () => '/v1/me',
        { current_password: TEST_PASSWORD, new_password: 'outra-senha-bem-longa' },
      ],
      ['ligar notificações', 'PUT', () => '/v1/me/push/subscription', makeDevice()],
      ['testar as notificações', 'POST', () => '/v1/me/push/test', { endpoint: 'x' }],
      ['mudar as notificações', 'PATCH', () => '/v1/me/notification-preferences', { hour: 8 }],
      [
        'criar uma chave de acesso',
        'POST',
        () => '/v1/me/passkeys/options',
        { password: TEST_PASSWORD },
      ],
      [
        'gravar uma chave',
        'POST',
        () => '/v1/me/passkeys',
        {
          name: 'x',
          credential: new FakeAuthenticator().create({ challenge: 'eA', user: { id: 'eA' } }),
        },
      ],
      [
        'renomear uma chave',
        'PATCH',
        () => '/v1/me/passkeys/0f4a7f1e-52a3-4a65-9d6d-5d0f6f1f2a3b',
        { name: 'x' },
      ],
      ['apagar uma chave', 'DELETE', () => '/v1/me/passkeys/0f4a7f1e-52a3-4a65-9d6d-5d0f6f1f2a3b'],
      ['excluir a conta', 'DELETE', () => '/v1/me', { password: TEST_PASSWORD }],
      ['excluir com a senha errada', 'DELETE', () => '/v1/me', { password: 'errada' }],
      ['reenviar a confirmação', 'POST', () => '/v1/me/email/resend'],
      ['criar um espaço', 'POST', () => '/v1/workspaces', { name: 'Outro' }],
      ['arquivar o espaço', 'DELETE', (ws) => ws],
      [
        'mudar o papel de um membro',
        'PATCH',
        (ws) => `${ws}/members/0f4a7f1e-52a3-4a65-9f0f-7a3c5b0e2d11`,
        { role: 'viewer' },
      ],
      ['remover um membro', 'DELETE', (ws) => `${ws}/members/0f4a7f1e-52a3-4a65-9f0f-7a3c5b0e2d11`],
      [
        'convidar',
        'POST',
        (ws) => `${ws}/invitations`,
        { email: 'bia@exemplo.com', access: 'viewer' },
      ],
      ['aceitar um convite', 'POST', () => '/v1/invitations/x'],
      ['criar acesso de agente', 'POST', (ws) => `${ws}/agent-grants`, { name: 'Agente' }],
      [
        'autorizar um agente',
        'POST',
        () => '/v1/oauth/consent',
        { request_id: '0f4a7f1e-52a3-4a65-9f0f-7a3c5b0e2d11', approve: true },
      ],
    ];

  it.each(BLOCKED)('%s: 403 DEMO_ACCOUNT, e nada muda', async (_name, method, url, payload) => {
    const { headers, ws } = await enter(DEMO);
    const res = await app.inject({ method, url: url(ws), headers, ...(payload && { payload }) });
    expect(res.statusCode, res.body).toBe(403);
    expect(res.json()).toMatchObject({
      error: {
        code: 'DEMO_ACCOUNT',
        message: 'Isso não está disponível na conta de demonstração.',
      },
    });
    // A senha de sempre continua entrando, e nenhum e-mail saiu.
    await enter(DEMO);
    await app.outbox.flush();
    expect(mailer.sent).toEqual([]);
    expect(await count('agent_grants')).toBe(0);
  });

  it.each(BLOCKED)(
    '%s: nas outras contas, nunca DEMO_ACCOUNT',
    async (_n, method, url, payload) => {
      const { headers, ws } = await enter(OTHER);
      const res = await app.inject({ method, url: url(ws), headers, ...(payload && { payload }) });
      expect(res.statusCode).not.toBe(500);
      expect(res.body).not.toContain('DEMO_ACCOUNT');
    },
  );

  it('esqueci a senha: 202 como sempre, sem link e sem e-mail', async () => {
    const request = vi.spyOn(passwordReset, 'requestPasswordReset');
    const forgot = (email: string) =>
      app.inject({ method: 'POST', url: '/v1/auth/password/forgot', payload: { email } });
    const demo = await forgot(DEMO);
    const nobody = await forgot('ninguem@exemplo.com');
    expect([demo.statusCode, demo.body]).toEqual([202, '']);
    expect([nobody.statusCode, nobody.body]).toEqual([202, '']);

    // O pedido da outra conta, feito depois, cria o link dela: os dois anteriores não criaram.
    await Promise.all(request.mock.results.map((r) => r.value as Promise<void>));
    await forgot(OTHER);
    await vi.waitFor(async () => expect(await count('user_tokens')).toBe(1));
    await app.outbox.flush();
    expect(mailer.sent.map((m) => m.to)).toEqual([OTHER]);
  });

  it.each([
    [DEMO, 200],
    [OTHER, 401],
  ])('sair de todas as sessões em %s: a outra sessão responde %i', async (email, other) => {
    const mine = await enter(email);
    const visitor = await enter(email);
    const res = await app.inject({
      method: 'POST',
      url: '/v1/auth/logout',
      headers: { 'x-requested-with': 'fetch' },
      cookies: { refresh_token: mine.cookie },
      payload: { all_sessions: true },
    });
    expect(res.statusCode).toBe(204);
    expect(await refresh(mine.cookie)).toBe(401);
    expect(await refresh(visitor.cookie)).toBe(other);
  });

  it('is_demo no login e em GET /v1/me', async () => {
    for (const [email, expected] of [
      [DEMO, true],
      [OTHER, false],
    ] as const) {
      const { body, headers } = await enter(email);
      expect(body.user.is_demo).toBe(expected);
      const me = await app.inject({ url: '/v1/me', headers });
      expect(me.json<Session['user']>().is_demo).toBe(expected);
    }
  });

  it('os dados do espaço ela muda normalmente', async () => {
    const { headers, ws } = await enter(DEMO);
    const res = await app.inject({
      method: 'POST',
      url: `${ws}/people`,
      headers,
      payload: { name: 'Bia' },
    });
    expect(res.statusCode, res.body).toBe(201);
  });

  it('toda rota que pode afetar a conta diz se a demonstração a usa', () => {
    // Falhou? Declare `config.demo` na rota: `blocked` se ela muda a conta ou manda e-mail.
    expect(app.demoUndecidedRoutes).toEqual([]);
  });

  it('a rota esquecida é apontada, e a pública não pode ser blocked', async () => {
    const other = await buildTestApp();
    other.post('/v1/esquecida', () => ({}));
    other.get('/v1/leitura', () => ({}));
    expect(other.demoUndecidedRoutes).toEqual(['POST /v1/esquecida']);
    expect(() =>
      other.post('/v1/publica', { config: { public: true, demo: 'blocked' } }, () => ({})),
    ).toThrow('rota pública');
    await other.close();
  });
});
