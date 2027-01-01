import { Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../../../src/app.js';
import { DEFAULT_PREFERENCES } from '../../../src/modules/push/schemas.js';
import { login, testConfig } from '../../helpers/app.js';
import { parseSetCookie } from '../../helpers/cookies.js';
import { asOwner, resetDb } from '../../helpers/db.js';
import { makeRegisteredUser, makeUser, TEST_PASSWORD } from '../../helpers/factories.js';
import { makeDevice, TEST_VAPID, type TestDevice } from '../../helpers/push.js';

interface Session {
  headers: { authorization: string };
  cookie: string;
}

describe('aparelhos e preferências de notificação (BE-200)', () => {
  let app: App;
  let raw: string;

  const build = (env: object = TEST_VAPID) => {
    const logStream = new Writable({
      write(chunk: Buffer, _enc, cb) {
        raw += chunk.toString();
        cb();
      },
    });
    return buildApp(testConfig({ LOG_LEVEL: 'trace', ...env }), { logStream });
  };

  beforeEach(async () => {
    await resetDb();
    raw = '';
    app = await build();
  });
  afterEach(() => app.close());

  const enter = async (email: string): Promise<Session> => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: { email, password: TEST_PASSWORD },
    });
    expect(res.statusCode, res.body).toBe(200);
    return {
      headers: { authorization: `Bearer ${res.json<{ access_token: string }>().access_token}` },
      cookie: parseSetCookie(res.headers['set-cookie']).value,
    };
  };
  const send = (
    method: 'PUT' | 'DELETE',
    headers: Session['headers'],
    payload: object,
    on: App = app,
  ) => on.inject({ method, url: '/v1/me/push/subscription', headers, payload });
  const put = async (session: Session, device: TestDevice) => {
    const res = await send('PUT', session.headers, device);
    expect(res.statusCode, res.body).toBe(204);
  };
  const logout = (cookie: string, payload?: object) =>
    app.inject({
      method: 'POST',
      url: '/v1/auth/logout',
      headers: { 'x-requested-with': 'fetch' },
      cookies: { refresh_token: cookie },
      ...(payload ? { payload } : {}),
    });
  const devices = async () =>
    (
      await asOwner<{ user_id: string; endpoint: string; p256dh: string }>(
        'SELECT user_id, endpoint, p256dh FROM push_subscriptions ORDER BY last_seen_at, id',
      )
    ).rows;
  const endpoints = async () => (await devices()).map((d) => d.endpoint);

  it('liga, repete sem duplicar, atualiza as chaves e desliga', async () => {
    const user = await makeRegisteredUser();
    const session = await enter(user.email);
    const device = makeDevice();
    await put(session, device);
    // O navegador manda `expirationTime` no toJSON().
    const newKeys = { ...makeDevice(device.endpoint), expirationTime: null };
    await put(session, newKeys);
    expect(await devices()).toEqual([
      { user_id: user.id, endpoint: device.endpoint, p256dh: newKeys.keys.p256dh },
    ]);

    const remove = () => send('DELETE', session.headers, { endpoint: device.endpoint });
    expect((await remove()).statusCode).toBe(204);
    expect(await devices()).toEqual([]);
    expect((await remove()).statusCode).toBe(204);
  });

  it('duas contas logadas no mesmo aparelho recebem, e cada uma sai só da própria (BE-213)', async () => {
    const [ana, bia] = [await makeRegisteredUser(), await makeRegisteredUser()];
    const device = makeDevice();
    const [first, second] = [await enter(ana.email), await enter(bia.email)];
    await put(first, device);
    await put(second, device);
    await put(first, device);
    expect((await devices()).map((d) => d.user_id)).toEqual([bia.id, ana.id]);

    await send('DELETE', second.headers, { endpoint: device.endpoint });
    expect((await devices()).map((d) => d.user_id)).toEqual([ana.id]);
    await put(second, device);
    await logout(first.cookie);
    expect((await devices()).map((d) => d.user_id)).toEqual([bia.id]);
  });

  it.each([
    ['venceu', `expires_at = now() - interval '1 day'`],
    ['foi revogada', 'revoked_at = now()'],
  ])('a conta cuja sessão %s sai quando outra registra o aparelho', async (_name, change) => {
    const [ana, bia] = [await makeRegisteredUser(), await makeRegisteredUser()];
    const [device, elsewhere] = [makeDevice(), makeDevice()];
    const session = await enter(ana.email);
    await put(session, device);
    await put(session, elsewhere);
    await asOwner(`UPDATE refresh_tokens SET ${change} WHERE user_id = $1`, [ana.id]);
    await put(await enter(bia.email), device);
    expect((await devices()).map((d) => [d.user_id, d.endpoint])).toEqual([
      [ana.id, elsewhere.endpoint],
      [bia.id, device.endpoint],
    ]);
  });

  it('sair apaga só o aparelho desta sessão; sair de todos, todos', async () => {
    const user = await makeRegisteredUser();
    const sessions = [await enter(user.email), await enter(user.email), await enter(user.email)];
    const mine = [makeDevice(), makeDevice(), makeDevice()];
    for (const [i, session] of sessions.entries()) await put(session, mine[i]!);
    const other = makeDevice();
    await put(await enter((await makeRegisteredUser()).email), other);

    await logout(sessions[0]!.cookie);
    expect(await endpoints()).toEqual([mine[1]!.endpoint, mine[2]!.endpoint, other.endpoint]);
    await logout(sessions[1]!.cookie, { all_sessions: true });
    expect(await endpoints()).toEqual([other.endpoint]);
  });

  it('depois de sair, o access token que ainda vale não religa o aparelho', async () => {
    const session = await enter((await makeRegisteredUser()).email);
    await logout(session.cookie);
    expect((await send('PUT', session.headers, makeDevice())).statusCode).toBe(401);
    expect(await devices()).toEqual([]);
  });

  it('a sessão que só venceu continua com o aparelho', async () => {
    const session = await enter((await makeRegisteredUser()).email);
    await asOwner(`UPDATE refresh_tokens SET expires_at = now() - interval '1 day'`);
    await put(session, makeDevice());
    expect(await devices()).toHaveLength(1);
  });

  it('trocar a senha apaga os das outras sessões; excluir a conta, todos', async () => {
    const user = await makeRegisteredUser();
    const [current, old] = [await enter(user.email), await enter(user.email)];
    const [kept, dropped] = [makeDevice(), makeDevice()];
    await put(current, kept);
    await put(old, dropped);
    const changed = await app.inject({
      method: 'PATCH',
      url: '/v1/me',
      headers: current.headers,
      payload: { current_password: TEST_PASSWORD, new_password: 'outra-senha-bem-longa' },
    });
    expect(changed.statusCode, changed.body).toBe(200);
    expect(await endpoints()).toEqual([kept.endpoint]);

    const gone = await app.inject({
      method: 'DELETE',
      url: '/v1/me',
      headers: current.headers,
      payload: { password: 'outra-senha-bem-longa' },
    });
    expect(gone.statusCode, gone.body).toBe(204);
    expect(await devices()).toEqual([]);
  });

  it('o 11º aparelho tira o usado há mais tempo', async () => {
    const session = await enter((await makeRegisteredUser()).email);
    const all = Array.from({ length: 11 }, () => makeDevice());
    for (const device of all.slice(0, 10)) await put(session, device);
    await put(session, all[0]!); // usado de novo: o mais antigo passa a ser o segundo
    await put(session, all[10]!);
    const left = await endpoints();
    expect(left).toHaveLength(10);
    expect(left).toContain(all[0]!.endpoint);
    expect(left).not.toContain(all[1]!.endpoint);
  });

  it.each([
    'https://fcm.googleapis.com.exemplo.com/x',
    'https://exemplofcm.googleapis.com/x',
    'https://push.apple.com.exemplo.com/x',
    'https://10.0.0.1/x',
    'https://localhost/x',
    'http://fcm.googleapis.com/x',
    'https://fcm.googleapis.com:8443/x',
    'https://fcm.googleapis.com:443/x',
    'https://fcm.googleapis.com@10.0.0.1/x',
    'https://a:b@fcm.googleapis.com/x',
    'https://10.0.0.1#.push.apple.com',
    ' https://fcm.googleapis.com/x',
    `https://fcm.googleapis.com/${'x'.repeat(2048)}`,
    'nada',
  ])('recusa o endereço %s', async (endpoint) => {
    const headers = await login(await makeUser());
    const res = await send('PUT', headers, makeDevice(endpoint));
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({
      error: { code: 'VALIDATION_ERROR', details: [{ field: 'endpoint' }] },
    });
    expect(await devices()).toEqual([]);
  });

  it.each([
    'https://web.push.apple.com/QOq',
    'https://updates.push.services.mozilla.com/wpush/v2/x',
    'https://wns2-by3p.notify.windows.com/w/?token=x',
  ])('aceita %s', async (endpoint) => {
    const headers = await login(await makeUser());
    expect((await send('PUT', headers, makeDevice(endpoint))).statusCode).toBe(204);
  });

  it('recusa chaves que não servem para cifrar', async () => {
    const headers = await login(await makeUser());
    const { endpoint, keys } = makeDevice();
    for (const bad of [
      { ...keys, p256dh: 'curta' },
      { ...keys, p256dh: `B${'A'.repeat(86)}` }, // fora da curva
      { ...keys, auth: 'x'.repeat(21) },
      { p256dh: keys.p256dh },
    ]) {
      expect((await send('PUT', headers, { endpoint, keys: bad })).statusCode).toBe(400);
    }
  });

  it('sem as chaves VAPID, a API sobe e diz que está desligado', async () => {
    const off = await build({});
    const headers = await login(await makeUser());
    const status = (on: App) => on.inject({ url: '/v1/me/push', headers });
    expect((await status(off)).json()).toEqual({ enabled: false, public_key: null });
    expect((await status(app)).json()).toEqual({
      enabled: true,
      public_key: TEST_VAPID.VAPID_PUBLIC_KEY,
    });
    const res = await send('PUT', headers, makeDevice(), off);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: { code: 'PUSH_DISABLED' } });
    await off.close();
  });

  it('endereço e chaves não saem no log, nem na recusa', async () => {
    const headers = await login(await makeUser());
    const good = makeDevice();
    const bad = makeDevice('https://exemplo.com/segredo-do-aparelho');
    await send('PUT', headers, good);
    await send('PUT', headers, bad);
    await send('DELETE', headers, { endpoint: good.endpoint });
    expect(raw).toContain('request completed');
    for (const secret of [good.endpoint, good.keys.auth, good.keys.p256dh, 'segredo-do-aparelho']) {
      expect(raw).not.toContain(secret);
    }
    expect(raw).not.toContain(TEST_VAPID.VAPID_PRIVATE_KEY);
  });

  describe('preferências', () => {
    const call = async (user: { id: string }, payload?: object) =>
      app.inject({
        method: payload ? 'PATCH' : 'GET',
        url: '/v1/me/notification-preferences',
        headers: await login(user),
        ...(payload ? { payload } : {}),
      });

    it('vêm com os padrões, os mesmos do banco, e mudam só no que foi enviado', async () => {
      const [ana, bia] = [await makeUser(), await makeUser()];
      expect((await call(ana)).json()).toEqual(DEFAULT_PREFERENCES);
      expect((await call(ana, {})).json()).toEqual(DEFAULT_PREFERENCES); // agora gravadas
      const changed = { ...DEFAULT_PREFERENCES, hour: 21, days_before: 0 };
      expect((await call(ana, { hour: 21, days_before: 0 })).json()).toEqual(changed);
      expect((await call(ana, { show_details: true, due_reminders: false })).json()).toEqual({
        ...changed,
        show_details: true,
        due_reminders: false,
      });
      expect((await call(bia)).json()).toEqual(DEFAULT_PREFERENCES);
    });

    it.each([{ hour: 5 }, { hour: 22 }, { hour: 9.5 }, { days_before: 4 }, { days_before: -1 }])(
      'recusa %j',
      async (payload) => {
        expect((await call(await makeUser(), payload)).statusCode).toBe(400);
      },
    );

    it('recusa nulo e campo desconhecido', async () => {
      const user = await makeUser();
      expect((await call(user, { due_reminders: null })).statusCode).toBe(400);
      expect((await call(user, { minuto: 1 })).statusCode).toBe(400);
    });
  });
});
