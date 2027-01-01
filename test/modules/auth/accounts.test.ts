import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { hashRefreshToken } from '../../../src/modules/auth/session.js';
import { buildTestApp } from '../../helpers/app.js';
import { parseSetCookies } from '../../helpers/cookies.js';
import { asOwner, resetDb } from '../../helpers/db.js';
import { makeRegisteredUser, TEST_PASSWORD } from '../../helpers/factories.js';

interface ErrorBody {
  error: { code: string };
}
type User = Awaited<ReturnType<typeof makeRegisteredUser>>;

const cookieOf = (user: { id: string }) => `refresh_token_${user.id}`;
const LEGACY = 'refresh_token';

describe('várias contas no mesmo navegador (BE-212)', () => {
  let app: App;
  let ip = 0;
  let ana: User;
  let bia: User;

  beforeEach(async () => {
    await resetDb();
    ana = await makeRegisteredUser({ email: 'ana@exemplo.com', name: 'Ana' });
    bia = await makeRegisteredUser({ email: 'bia@exemplo.com', name: 'Bia' });
    app = await buildTestApp();
  });
  afterEach(() => app.close());

  /** Um navegador: guarda e apaga os cookies que a API manda, e os devolve em cada pedido. */
  function browser(jar: Record<string, string> = {}) {
    const send = async (method: 'GET' | 'POST', path: string, payload?: object) => {
      const res = await app.inject({
        method,
        url: `/v1/auth/${path}`,
        headers: { 'x-requested-with': 'fetch' },
        cookies: jar,
        remoteAddress: `10.9.0.${++ip % 250}`,
        ...(payload ? { payload } : {}),
      });
      const header = res.headers['set-cookie'];
      for (const { name, value } of header ? parseSetCookies(header) : []) {
        if (value) jar[name!] = value;
        else delete jar[name!];
      }
      return res;
    };
    return {
      jar,
      send,
      login: async (user: User) => {
        const res = await send('POST', 'login', { email: user.email, password: TEST_PASSWORD });
        expect(res.statusCode, res.body).toBe(200);
      },
      refresh: (user?: { id: string }) =>
        send('POST', 'refresh', user ? { user_id: user.id } : undefined),
      accounts: async () =>
        (await send('GET', 'accounts')).json<{ data: { id: string }[] }>().data.map((a) => a.id),
    };
  }

  /** De quem é o access token da resposta. */
  const ownerOf = async (res: Awaited<ReturnType<App['inject']>>) => {
    expect(res.statusCode, res.body).toBe(200);
    const { access_token } = res.json<{ access_token: string }>();
    const me = await app.inject({
      url: '/v1/me',
      headers: { authorization: `Bearer ${access_token}` },
    });
    return me.json<{ id: string }>().id;
  };
  const code = (res: Awaited<ReturnType<App['inject']>>) => res.json<ErrorBody>().error.code;

  /** Troca o cookie da conta pelo que a versão anterior da API gravava. */
  const makeLegacy = (jar: Record<string, string>, user: User) => {
    jar[LEGACY] = jar[cookieOf(user)]!;
    delete jar[cookieOf(user)];
  };
  const sessionsOf = async (user: User) =>
    (
      await asOwner<{ expires_at: Date; revoked_at: Date | null }>(
        'SELECT expires_at, revoked_at FROM refresh_tokens WHERE user_id = $1 ORDER BY created_at',
        [user.id],
      )
    ).rows;

  it('cada conta tem o próprio cookie e renova a própria sessão', async () => {
    const b = browser();
    await b.login(ana);
    await b.login(bia);
    expect(Object.keys(b.jar).sort()).toEqual([cookieOf(ana), cookieOf(bia)].sort());

    const before = { ...b.jar };
    expect(await ownerOf(await b.refresh(ana))).toBe(ana.id);
    expect(b.jar[cookieOf(ana)]).not.toBe(before[cookieOf(ana)]);
    expect(b.jar[cookieOf(bia)]).toBe(before[cookieOf(bia)]);
    expect(await ownerOf(await b.refresh(bia))).toBe(bia.id);
    expect(await ownerOf(await b.refresh(ana))).toBe(ana.id);
  });

  it('sem user_id vale o login mais recente, mesmo depois de renovar a outra', async () => {
    const b = browser();
    await b.login(ana);
    await b.login(bia);
    await b.refresh(ana);
    expect(await ownerOf(await b.refresh())).toBe(bia.id);
  });

  it('a conta sem sessão aqui dá 401 e não mexe nas outras', async () => {
    const b = browser();
    await b.login(ana);
    const res = await b.refresh(bia);
    expect(res.statusCode).toBe(401);
    expect(code(res)).toBe('INVALID_REFRESH_TOKEN');
    expect(Object.keys(b.jar)).toEqual([cookieOf(ana)]);
    expect(await ownerOf(await b.refresh(ana))).toBe(ana.id);
  });

  it('o nome do cookie não prova de quem é o token', async () => {
    const b = browser();
    await b.login(bia);
    const forged = browser({ [cookieOf(ana)]: b.jar[cookieOf(bia)]! });
    const res = await forged.refresh(ana);
    expect(res.statusCode).toBe(401);
    expect((await sessionsOf(bia)).every((s) => s.revoked_at === null)).toBe(true);
  });

  it('o reuso de um token derruba só a sessão daquela conta', async () => {
    const b = browser();
    await b.login(ana);
    await b.login(bia);
    const stolen = { ...b.jar };
    await b.refresh(ana);
    await asOwner(`UPDATE refresh_tokens SET used_at = now() - interval '11 seconds'
                    WHERE used_at IS NOT NULL`);
    expect((await browser(stolen).refresh(ana)).statusCode).toBe(401);
    expect((await b.refresh(ana)).statusCode).toBe(401);
    expect(await ownerOf(await b.refresh(bia))).toBe(bia.id);
  });

  describe('o cookie antigo', () => {
    it.each([['sem user_id'], ['com user_id']])(
      '%s: renova, troca de nome e mantém o vencimento',
      async (how) => {
        const b = browser();
        await b.login(ana);
        makeLegacy(b.jar, ana);
        expect(await b.accounts()).toEqual([ana.id]);
        expect(await ownerOf(await b.refresh(how === 'com user_id' ? ana : undefined))).toBe(
          ana.id,
        );
        expect(Object.keys(b.jar)).toEqual([cookieOf(ana)]);
        const [first, second] = await sessionsOf(ana);
        expect(second!.expires_at).toEqual(first!.expires_at);
        expect(await ownerOf(await b.refresh(ana))).toBe(ana.id);
      },
    );

    it('continua quando entra outra conta', async () => {
      const b = browser();
      await b.login(ana);
      makeLegacy(b.jar, ana);
      await b.login(bia);
      expect(await b.accounts()).toEqual([ana.id, bia.id]);
      await b.refresh(bia);
      expect(await ownerOf(await b.refresh(ana))).toBe(ana.id);
    });

    it('sair de outra conta não o apaga; sair da dona, sim', async () => {
      const b = browser();
      await b.login(ana);
      makeLegacy(b.jar, ana);
      await b.login(bia);
      await b.send('POST', 'logout', { user_id: bia.id });
      expect(Object.keys(b.jar)).toEqual([LEGACY]);
      await b.send('POST', 'logout', { user_id: ana.id });
      expect(b.jar).toEqual({});
    });
  });

  describe('GET /v1/auth/accounts', () => {
    it('lista por nome, só com o necessário, sem gastar os tokens nem ficar em cache', async () => {
      const b = browser();
      await b.login(bia);
      await b.login(ana);
      const jar = { ...b.jar };
      const res = await b.send('GET', 'accounts');
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.json()).toEqual({
        data: [ana, bia].map((u, i) => ({
          id: u.id,
          display_name: ['Ana', 'Bia'][i],
          email: u.email,
          is_demo: false,
        })),
      });
      expect(b.jar).toEqual(jar);
      expect((await b.refresh(ana)).statusCode).toBe(200);
    });

    it('sem cookie é vazia, e sem o cabeçalho é recusada', async () => {
      expect(await browser().accounts()).toEqual([]);
      expect((await app.inject({ url: '/v1/auth/accounts' })).statusCode).toBe(400);
    });

    it.each([
      ['vencida', `UPDATE refresh_tokens SET expires_at = now() - interval '1 day'`],
      ['revogada', 'UPDATE refresh_tokens SET revoked_at = now()'],
      ['já usada', `UPDATE refresh_tokens SET used_at = now() - interval '11 seconds'`],
    ])('não mostra a sessão %s', async (_name, change) => {
      const b = browser();
      await b.login(ana);
      await b.login(bia);
      await asOwner(`${change} WHERE user_id = $1`, [ana.id]);
      expect(await b.accounts()).toEqual([bia.id]);
    });

    it('não mostra a conta excluída', async () => {
      const b = browser();
      await b.login(ana);
      await asOwner('UPDATE users SET deleted_at = now() WHERE id = $1', [ana.id]);
      expect(await b.accounts()).toEqual([]);
    });
  });

  describe('sair', () => {
    it('de uma conta deixa a outra', async () => {
      const b = browser();
      await b.login(ana);
      await b.login(bia);
      expect((await b.send('POST', 'logout', { user_id: ana.id })).statusCode).toBe(204);
      expect(await b.accounts()).toEqual([bia.id]);
      expect(Object.keys(b.jar)).toEqual([cookieOf(bia)]);
      expect((await sessionsOf(ana))[0]!.revoked_at).not.toBeNull();
    });

    it('sem user_id sai só do login mais recente', async () => {
      const b = browser();
      await b.login(ana);
      await b.login(bia);
      await b.send('POST', 'logout');
      expect(await b.accounts()).toEqual([ana.id]);
    });

    it('de uma conta que não está aqui: 204, e nada muda', async () => {
      const b = browser();
      await b.login(ana);
      expect(
        (await b.send('POST', 'logout', { user_id: bia.id, all_sessions: true })).statusCode,
      ).toBe(204);
      expect(await b.accounts()).toEqual([ana.id]);
    });

    it('all_sessions vale só para a conta pedida', async () => {
      const [b, phone] = [browser(), browser()];
      for (const user of [ana, bia]) {
        await b.login(user);
        await phone.login(user);
      }
      await b.send('POST', 'logout', { user_id: ana.id, all_sessions: true });
      expect(await phone.accounts()).toEqual([bia.id]);
      expect(await b.accounts()).toEqual([bia.id]);
    });

    it('all_accounts sai de todas aqui, e de nenhuma em outro aparelho', async () => {
      const [b, phone] = [browser(), browser()];
      for (const user of [ana, bia]) {
        await b.login(user);
        await phone.login(user);
      }
      expect((await b.send('POST', 'logout', { all_accounts: true })).statusCode).toBe(204);
      expect(b.jar).toEqual({});
      expect(await phone.accounts()).toEqual([ana.id, bia.id]);
    });

    it('all_accounts não combina com os outros campos', async () => {
      const b = browser();
      await b.login(ana);
      for (const extra of [{ user_id: ana.id }, { all_sessions: true }]) {
        const res = await b.send('POST', 'logout', { all_accounts: true, ...extra });
        expect(res.statusCode).toBe(400);
      }
      expect(await b.accounts()).toEqual([ana.id]);
    });
  });

  it('excluir a conta apaga só o cookie dela', async () => {
    const b = browser();
    await b.login(ana);
    await b.login(bia);
    const token = (await b.refresh(ana)).json<{ access_token: string }>().access_token;
    const res = await app.inject({
      method: 'DELETE',
      url: '/v1/me',
      headers: { authorization: `Bearer ${token}` },
      payload: { password: TEST_PASSWORD },
    });
    expect(res.statusCode, res.body).toBe(204);
    expect(parseSetCookies(res.headers['set-cookie']).map((c) => c.name)).toEqual([cookieOf(ana)]);
    expect(await b.accounts()).toEqual([bia.id]);
  });

  describe('com 5 contas', () => {
    let b: ReturnType<typeof browser>;
    let first: User;
    beforeEach(async () => {
      b = browser();
      for (let i = 0; i < 5; i += 1) {
        const user = await makeRegisteredUser();
        if (i === 0) first = user;
        await b.login(user);
      }
    });

    it('a sexta é recusada no login e no cadastro, sem gravar nada', async () => {
      const jar = { ...b.jar };
      const res = await b.send('POST', 'login', { email: ana.email, password: TEST_PASSWORD });
      expect(res.statusCode).toBe(409);
      expect(code(res)).toBe('TOO_MANY_ACCOUNTS');
      expect(await sessionsOf(ana)).toEqual([]);

      const signUp = await b.send('POST', 'register', {
        email: 'nova@exemplo.com',
        password: 'uma-senha-longa',
        display_name: 'Nova',
      });
      expect(code(signUp)).toBe('TOO_MANY_ACCOUNTS');
      const { rows } = await asOwner(`SELECT 1 FROM users WHERE email = 'nova@exemplo.com'`);
      expect(rows).toEqual([]);
      expect(b.jar).toEqual(jar);
    });

    it('senha errada continua dando a resposta de senha errada', async () => {
      const res = await b.send('POST', 'login', { email: ana.email, password: 'errada-errada' });
      expect(code(res)).toBe('INVALID_CREDENTIALS');
    });

    it('entrar de novo com uma delas pode, e sair de uma abre lugar', async () => {
      await b.login(first);
      await b.send('POST', 'logout', { user_id: first.id });
      await b.login(ana);
      expect(await b.accounts()).toHaveLength(5);
    });
  });

  it('os tokens não ficam no banco em claro', async () => {
    const b = browser();
    await b.login(ana);
    const { rows } = await asOwner<{ token_hash: Buffer }>('SELECT token_hash FROM refresh_tokens');
    expect(rows[0]!.token_hash.equals(hashRefreshToken(b.jar[cookieOf(ana)]!))).toBe(true);
  });
});
