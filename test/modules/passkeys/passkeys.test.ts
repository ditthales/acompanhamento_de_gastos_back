import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { MAX_PASSKEYS } from '../../../src/modules/passkeys/service.js';
import { buildTestApp } from '../../helpers/app.js';
import { parseSetCookie } from '../../helpers/cookies.js';
import { asOwner, resetDb } from '../../helpers/db.js';
import { makeRegisteredUser, TEST_PASSWORD } from '../../helpers/factories.js';
import { FakeAuthenticator } from '../../helpers/passkey.js';

type CreateOptions = Parameters<FakeAuthenticator['create']>[0];
type Tweaks = NonNullable<Parameters<FakeAuthenticator['create']>[1]>;

describe('chaves de acesso (BE-203)', () => {
  let app: App;
  let ana: { id: string; email: string };
  let headers: { authorization: string };
  let ip = 0;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
    ana = await makeRegisteredUser({ email: 'ana@exemplo.com' });
    headers = await enter('ana@exemplo.com');
  });
  afterEach(() => app.close());

  const post = (url: string, payload?: object, auth?: object) =>
    app.inject({
      method: 'POST',
      url,
      headers: { ...auth },
      remoteAddress: `10.0.0.${(ip++ % 250) + 1}`, // o limite por IP tem o próprio teste
      ...(payload && { payload }),
    });
  const enter = async (email: string) => {
    const res = await post('/v1/auth/login', { email, password: TEST_PASSWORD });
    expect(res.statusCode).toBe(200);
    return { authorization: `Bearer ${res.json<{ access_token: string }>().access_token}` };
  };
  const createOptions = (auth = headers, password = TEST_PASSWORD) =>
    post('/v1/me/passkeys/options', { password }, auth);
  const save = (credential: object, auth = headers, name = 'iPhone') =>
    post('/v1/me/passkeys', { name, credential }, auth);
  /** Cria uma chave do começo ao fim e devolve o aparelho. */
  const register = async (auth = headers, tweaks: Tweaks = {}) => {
    const device = new FakeAuthenticator();
    const options = (await createOptions(auth)).json<CreateOptions>();
    const res = await save(device.create(options, tweaks), auth);
    expect(res.statusCode, res.body).toBe(201);
    return { device, id: res.json<{ id: string }>().id };
  };
  const loginOptions = async () =>
    (await post('/v1/auth/passkey/options')).json<{ challenge: string }>();
  const signIn = async (device: FakeAuthenticator, tweaks: Tweaks = {}) =>
    post('/v1/auth/passkey/login', { credential: device.get(await loginOptions(), tweaks) });
  const refused = (res: Awaited<ReturnType<typeof post>>, status: number) => {
    expect(res.statusCode, res.body).toBe(status);
    expect(res.json()).toMatchObject({ error: { code: 'INVALID_PASSKEY' } });
    expect(res.headers['set-cookie']).toBeUndefined();
  };
  const count = async (table: string) =>
    (await asOwner<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]!.n;

  describe('entrar', () => {
    it('abre a mesma sessão do login com senha', async () => {
      const { device, id } = await register();
      const res = await signIn(device);
      expect(res.statusCode, res.body).toBe(200);

      const byPassword = await post('/v1/auth/login', {
        email: ana.email,
        password: TEST_PASSWORD,
      });
      const body = res.json<{ access_token: string }>();
      expect(body).toEqual({
        ...byPassword.json<object>(),
        access_token: expect.any(String) as string,
      });

      const cookie = parseSetCookie(res.headers['set-cookie']);
      const other = parseSetCookie(byPassword.headers['set-cookie']);
      expect({ ...cookie, value: '' }).toEqual({ ...other, value: '' });

      const list = await app.inject({
        url: '/v1/me/passkeys',
        headers: { authorization: `Bearer ${body.access_token}` },
      });
      expect(list.json()).toEqual({
        data: [
          {
            id,
            name: 'iPhone',
            created_at: expect.any(String) as string,
            last_used_at: expect.any(String) as string,
          },
        ],
      });

      // "Sair de todos" também a alcança.
      const out = await app.inject({
        method: 'POST',
        url: '/v1/auth/logout',
        headers: { 'x-requested-with': 'fetch' },
        cookies: { refresh_token: other.value },
        payload: { all_sessions: true },
      });
      expect(out.statusCode).toBe(204);
      const refresh = await app.inject({
        method: 'POST',
        url: '/v1/auth/refresh',
        headers: { 'x-requested-with': 'fetch' },
        cookies: { refresh_token: cookie.value },
      });
      expect(refresh.statusCode).toBe(401);
    });

    it('cada desafio vale uma vez, e não depois de 5 minutos', async () => {
      const { device } = await register();
      const credential = device.get(await loginOptions());
      expect((await post('/v1/auth/passkey/login', { credential })).statusCode).toBe(200);
      refused(await post('/v1/auth/passkey/login', { credential }), 401);

      const late = device.get(await loginOptions());
      await asOwner('UPDATE passkey_challenges SET expires_at = now()');
      refused(await post('/v1/auth/passkey/login', { credential: late }), 401);
    });

    it('o mesmo desafio em dois pedidos ao mesmo tempo: só um entra', async () => {
      const { device } = await register();
      const credential = device.get(await loginOptions());
      const statuses = (
        await Promise.all([1, 2, 3].map(() => post('/v1/auth/passkey/login', { credential })))
      ).map((r) => r.statusCode);
      expect(statuses.sort()).toEqual([200, 401, 401]);
    });

    it('uma resposta recusada também gasta o desafio', async () => {
      const { device } = await register();
      const options = await loginOptions();
      const attempt = (tweaks: Tweaks) =>
        post('/v1/auth/passkey/login', { credential: device.get(options, tweaks) });
      refused(await attempt({ verified: false }), 401);
      refused(await attempt({}), 401);
    });

    it('desafio inventado, ou de criação, não entra', async () => {
      const { device } = await register();
      const creation = (await createOptions()).json<CreateOptions>();
      for (const challenge of ['aW52ZW50YWRv', creation.challenge]) {
        refused(
          await post('/v1/auth/passkey/login', { credential: device.get({ challenge }) }),
          401,
        );
      }
    });

    it.each<[string, Tweaks]>([
      ['outra origem', { origin: 'https://golpe.com' }],
      ['outro domínio', { rpId: 'golpe.com' }],
      ['sem conferir a pessoa', { verified: false }],
      ['tipo de criação', { type: 'webauthn.create' }],
      ['outra pessoa', { userHandle: Buffer.from('outra').toString('base64url') }],
    ])('%s: recusado', async (_case, tweaks) => {
      const { device } = await register();
      refused(await signIn(device, tweaks), 401);
      expect((await signIn(device)).statusCode).toBe(200);
    });

    it('assinatura de outro aparelho com o id deste: recusada', async () => {
      const { device } = await register();
      const fake = new FakeAuthenticator();
      const options = await loginOptions();
      const { signature } = fake.get(options).response;
      const good = device.get(options);
      const credential = { ...good, response: { ...good.response, signature } };
      refused(await post('/v1/auth/passkey/login', { credential }), 401);
    });

    it('chave desconhecida e conteúdo quebrado: a mesma recusa', async () => {
      const unknown = new FakeAuthenticator();
      refused(await signIn(unknown, { userHandle: 'eA' }), 401);
      const broken = unknown.get(await loginOptions(), { userHandle: 'eA' });
      broken.response.clientDataJSON = 'bnVsbA'; // null
      refused(await post('/v1/auth/passkey/login', { credential: broken }), 401);
    });

    it('contador que não avança recusa; sempre 0, não', async () => {
      const { device } = await register(headers, { counter: 5 });
      expect((await signIn(device, { counter: 6 })).statusCode).toBe(200);
      refused(await signIn(device, { counter: 6 }), 401);
      refused(await signIn(device, { counter: 0 }), 401);
      expect((await signIn(device, { counter: 9 })).statusCode).toBe(200);

      const { device: synced } = await register();
      for (let i = 0; i < 3; i++) expect((await signIn(synced)).statusCode).toBe(200);
    });

    it('conta excluída não entra', async () => {
      const { device } = await register();
      await asOwner('UPDATE users SET deleted_at = now() WHERE id = $1', [ana.id]);
      refused(await signIn(device), 401);
    });

    it('trocar a senha não apaga a chave', async () => {
      const { device } = await register();
      const res = await app.inject({
        method: 'PATCH',
        url: '/v1/me',
        headers,
        payload: { current_password: TEST_PASSWORD, new_password: 'outra-senha-bem-longa' },
      });
      expect(res.statusCode).toBe(200);
      expect((await signIn(device)).statusCode).toBe(200);
    });

    it('as opções não dizem nada de ninguém', async () => {
      const before = await loginOptions();
      await register();
      const after = await loginOptions();
      expect({ ...after, challenge: '' }).toEqual({ ...before, challenge: '' });
      expect(after).toEqual({
        challenge: expect.any(String) as string,
        rpId: 'localhost',
        timeout: 300_000,
        userVerification: 'required',
      });
    });

    it.each(['options', 'login'])('/v1/auth/passkey/%s: 10 por minuto por IP', async (route) => {
      const hit = () => app.inject({ method: 'POST', url: `/v1/auth/passkey/${route}` });
      for (let i = 0; i < 10; i++) expect((await hit()).statusCode).not.toBe(429);
      expect((await hit()).statusCode).toBe(429);
    });
  });

  describe('criar', () => {
    it('pede uma chave que o aparelho guarda e confere, com o UUID, e avisa por e-mail', async () => {
      const options = (await createOptions()).json<CreateOptions & Record<string, unknown>>();
      expect(options).toMatchObject({
        rp: { id: 'localhost', name: 'Tudo Acertado' },
        user: { id: Buffer.from(ana.id).toString('base64url'), name: ana.email },
        authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
        attestation: 'none',
        excludeCredentials: [],
      });

      const device = new FakeAuthenticator();
      const res = await save(device.create(options), headers, '  Meu iPhone ');
      expect(res.statusCode).toBe(201);
      expect(res.json()).toMatchObject({ name: 'Meu iPhone', last_used_at: null });

      const { rows } = await asOwner<{ template: string; payload: { name: string } }>(
        'SELECT template, payload FROM email_outbox WHERE to_email = $1',
        [ana.email],
      );
      expect(rows).toEqual([
        {
          template: 'chave_criada',
          payload: { name: 'Meu iPhone', link: 'http://localhost:5173/configuracoes' },
        },
      ]);

      const next = (await createOptions()).json<Record<string, unknown>>();
      expect(next.excludeCredentials).toEqual([
        {
          id: device.id.toString('base64url'),
          type: 'public-key',
          transports: ['internal', 'hybrid'],
        },
      ]);
    });

    it('senha errada: 401, e conta para o bloqueio do login', async () => {
      for (let i = 0; i < 5; i++) {
        const res = await createOptions(headers, 'errada');
        expect(res.statusCode).toBe(401);
        expect(res.json()).toMatchObject({ error: { code: 'INVALID_CREDENTIALS' } });
      }
      expect((await createOptions()).statusCode).toBe(429);
      const login = await post('/v1/auth/login', { email: ana.email, password: TEST_PASSWORD });
      expect(login.statusCode).toBe(429);
      expect(await count('passkey_challenges')).toBe(0);
    });

    it('desafio repetido, vencido, de entrada ou de outra pessoa: recusado', async () => {
      const device = new FakeAuthenticator();
      const options = (await createOptions()).json<CreateOptions>();
      const bia = await makeRegisteredUser({ email: 'bia@exemplo.com' });
      const biaHeaders = await enter(bia.email);
      refused(await save(device.create(options), biaHeaders), 400);

      expect((await save(device.create(options))).statusCode).toBe(201);
      refused(await save(new FakeAuthenticator().create(options)), 400);

      const late = (await createOptions()).json<CreateOptions>();
      await asOwner('UPDATE passkey_challenges SET expires_at = now()');
      refused(await save(new FakeAuthenticator().create(late)), 400);

      const { challenge } = await loginOptions();
      refused(await save(new FakeAuthenticator().create({ ...late, challenge })), 400);
      expect(await count('passkeys')).toBe(1);
    });

    it.each<[string, Tweaks]>([
      ['outra origem', { origin: 'https://golpe.com' }],
      ['outro domínio', { rpId: 'golpe.com' }],
      ['sem conferir a pessoa', { verified: false }],
      ['tipo de entrada', { type: 'webauthn.get' }],
      ['com certificado do fabricante', { certificate: true }],
    ])('%s: recusado', async (_case, tweaks) => {
      const options = (await createOptions()).json<CreateOptions>();
      refused(await save(new FakeAuthenticator().create(options, tweaks)), 400);
      expect(await count('passkeys')).toBe(0);
    });

    it('a mesma chave outra vez, mesmo por outra pessoa: 409', async () => {
      const { device } = await register();
      const bia = await makeRegisteredUser({ email: 'bia@exemplo.com' });
      const biaHeaders = await enter(bia.email);
      const options = (await createOptions(biaHeaders)).json<CreateOptions>();
      expect((await save(device.create(options), biaHeaders)).statusCode).toBe(409);
    });

    it('até 10, mesmo com pedidos ao mesmo tempo', async () => {
      for (let i = 0; i < MAX_PASSKEYS - 1; i++) await register();
      const pending = [];
      for (let i = 0; i < 3; i++) {
        const options = (await createOptions()).json<CreateOptions>();
        pending.push(new FakeAuthenticator().create(options));
      }
      const statuses = (await Promise.all(pending.map((c) => save(c)))).map((r) => r.statusCode);
      expect(statuses.sort()).toEqual([201, 422, 422]);
      const full = await createOptions();
      expect(full.statusCode).toBe(422);
      expect(full.json()).toMatchObject({ error: { details: [{ issue: 'too_many_passkeys' }] } });
    });
  });

  describe('renomear e apagar', () => {
    it('só as próprias', async () => {
      const { device, id } = await register();
      const bia = await makeRegisteredUser({ email: 'bia@exemplo.com' });
      const biaHeaders = await enter(bia.email);
      const call = (method: 'PATCH' | 'DELETE', auth: object, payload?: object) =>
        app.inject({
          method,
          url: `/v1/me/passkeys/${id}`,
          headers: { ...auth },
          ...(payload && { payload }),
        });

      expect((await call('PATCH', biaHeaders, { name: 'x' })).statusCode).toBe(404);
      expect((await call('DELETE', biaHeaders)).statusCode).toBe(404);
      const list = await app.inject({ url: '/v1/me/passkeys', headers: biaHeaders });
      expect(list.json()).toEqual({ data: [] });

      const renamed = await call('PATCH', headers, { name: 'Antigo' });
      expect(renamed.json()).toMatchObject({ id, name: 'Antigo' });
      expect((await call('PATCH', headers, { name: '  ' })).statusCode).toBe(400);

      expect((await call('DELETE', headers)).statusCode).toBe(204);
      expect((await call('DELETE', headers)).statusCode).toBe(404);
      refused(await signIn(device), 401);
    });
  });
});
