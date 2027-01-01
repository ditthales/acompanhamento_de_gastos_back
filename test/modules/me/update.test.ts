import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login as tokenWithoutSession } from '../../helpers/app.js';
import { parseSetCookie } from '../../helpers/cookies.js';
import { asOwner, resetDb } from '../../helpers/db.js';
import {
  addMember,
  makeRegisteredUser,
  makeWorkspace,
  TEST_PASSWORD,
} from '../../helpers/factories.js';

const EMAIL = 'ana@exemplo.com';
const NEW_PASSWORD = 'outra-senha-bem-longa';

interface UserBody {
  id: string;
  email: string;
  display_name: string;
  locale: string;
  timezone: string;
}
interface ErrorBody {
  error: { code: string; details?: { field?: string; issue: string }[] };
}

describe('PATCH /v1/me (BE-016)', () => {
  let app: App;
  let ana: Awaited<ReturnType<typeof makeRegisteredUser>>;
  let ip = 0;

  beforeEach(async () => {
    await resetDb();
    ana = await makeRegisteredUser({ email: EMAIL });
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  /** Login de verdade: access token com `sid` e o refresh token do cookie. */
  const login = async (password = TEST_PASSWORD) => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: { email: EMAIL, password },
      remoteAddress: `10.16.0.${++ip % 250}`,
    });
    return {
      status: res.statusCode,
      refresh: parseSetCookie(res.headers['set-cookie']).value,
      headers: { authorization: `Bearer ${res.json<{ access_token: string }>().access_token}` },
    };
  };

  const patch = (headers: Record<string, string>, payload: unknown) =>
    app.inject({ method: 'PATCH', url: '/v1/me', headers, payload: payload as object });

  const refresh = (token: string) =>
    app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      headers: { 'x-requested-with': 'fetch' },
      cookies: { refresh_token: token },
    });

  const selfNames = async () =>
    (
      await asOwner<{ workspace_id: string; name: string }>(
        'SELECT workspace_id, name FROM people WHERE is_self ORDER BY workspace_id',
      )
    ).rows;

  const profile = async () =>
    (
      await asOwner<{ display_name: string; locale: string; timezone: string }>(
        'SELECT display_name, locale, timezone FROM users WHERE id = $1',
        [ana.id],
      )
    ).rows[0]!;

  const expect400 = (res: Awaited<ReturnType<typeof patch>>, field: string) => {
    expect(res.statusCode).toBe(400);
    const body = res.json<ErrorBody>();
    expect(body.error.code).toBe('VALIDATION_ERROR');
    expect(body.error.details?.map((d) => d.field)).toContain(field);
  };

  describe('perfil', () => {
    it('trocar o nome devolve o perfil e atualiza a pessoa "eu" (people.is_self)', async () => {
      const res = await patch(await tokenWithoutSession(ana), { display_name: 'Ana Souza' });

      expect(res.statusCode).toBe(200);
      expect(res.json<UserBody>()).toEqual({
        id: ana.id,
        email: EMAIL,
        display_name: 'Ana Souza',
        locale: 'pt-BR',
        timezone: 'America/Sao_Paulo',
        email_verified_at: null,
        is_demo: false,
      });
      expect((await profile()).display_name).toBe('Ana Souza');
      expect(await selfNames()).toEqual([{ workspace_id: ana.workspaceId, name: 'Ana Souza' }]);
    });

    it('renomeia o "eu" só nos workspaces em que é owner', async () => {
      const bia = await makeRegisteredUser({ email: 'bia@exemplo.com' });
      // Workspace extra da Ana, com a pessoa "eu" dela.
      const extra = await makeWorkspace(ana, 'Viagem');
      await asOwner(`INSERT INTO people (workspace_id, name, is_self) VALUES ($1, 'Ana', true)`, [
        extra.id,
      ]);
      // Ana é editora no workspace da Bia: o "eu" de lá é a Bia e não muda.
      await addMember({ id: bia.workspaceId }, ana, 'editor');

      await patch(await tokenWithoutSession(ana), { display_name: 'Ana Souza' });

      const names = Object.fromEntries((await selfNames()).map((r) => [r.workspace_id, r.name]));
      expect(names).toEqual({
        [ana.workspaceId]: 'Ana Souza',
        [extra.id]: 'Ana Souza',
        [bia.workspaceId]: 'Usuário de teste',
      });
    });

    it('idioma e fuso: grava e devolve o fuso na grafia canônica', async () => {
      const res = await patch(await tokenWithoutSession(ana), {
        locale: 'en-US',
        timezone: 'europe/lisbon',
      });

      expect(res.statusCode).toBe(200);
      expect(res.json<UserBody>()).toMatchObject({
        display_name: 'Usuário de teste',
        locale: 'en-US',
        timezone: 'Europe/Lisbon',
      });
      expect(await profile()).toEqual({
        display_name: 'Usuário de teste',
        locale: 'en-US',
        timezone: 'Europe/Lisbon',
      });
    });

    it('corpo vazio: 200 sem mudar nada', async () => {
      const res = await patch(await tokenWithoutSession(ana), {});
      expect(res.statusCode).toBe(200);
      expect(res.json<UserBody>().display_name).toBe('Usuário de teste');
    });

    it.each([
      ['display_name', { display_name: '' }],
      ['display_name', { display_name: 'x'.repeat(81) }],
      ['display_name', { display_name: ' Ana' }],
      ['locale', { locale: 'es-ES' }],
      ['timezone', { timezone: 'Marte/Olimpo' }],
      ['timezone', { timezone: '+03:00' }],
      ['timezone', { timezone: 42 }],
    ])('%s inválido → 400 (%j)', async (field, payload) => {
      expect400(await patch(await tokenWithoutSession(ana), payload), field);
      expect((await profile()).display_name).toBe('Usuário de teste');
    });

    it('e-mail não muda por aqui: campo desconhecido → 400', async () => {
      expect400(
        await patch(await tokenWithoutSession(ana), { email: 'outro@exemplo.com' }),
        'email',
      );
    });

    it('nome igual ao de outra pessoa do workspace → 409 DUPLICATE_NAME e nada muda', async () => {
      await asOwner(`INSERT INTO people (workspace_id, name) VALUES ($1, 'Bia')`, [
        ana.workspaceId,
      ]);

      const res = await patch(await tokenWithoutSession(ana), { display_name: 'bia' });

      expect(res.statusCode).toBe(409);
      expect(res.json<ErrorBody>().error.code).toBe('DUPLICATE_NAME');
      expect((await profile()).display_name).toBe('Usuário de teste');
    });

    it('sem token → 401', async () => {
      const res = await app.inject({ method: 'PATCH', url: '/v1/me', payload: {} });
      expect(res.statusCode).toBe(401);
    });
  });

  describe('senha', () => {
    it('troca certa: a sessão atual continua, a outra cai e só a senha nova entra', async () => {
      const current = await login();
      const other = await login();

      const res = await patch(current.headers, {
        current_password: TEST_PASSWORD,
        new_password: NEW_PASSWORD,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json<UserBody>().id).toBe(ana.id);

      // A outra sessão não renova mais.
      const otherRefresh = await refresh(other.refresh);
      expect(otherRefresh.statusCode).toBe(401);
      expect(otherRefresh.json<ErrorBody>().error.code).toBe('INVALID_REFRESH_TOKEN');

      // A atual renova normalmente, e o access token dela segue valendo.
      expect((await refresh(current.refresh)).statusCode).toBe(200);
      expect(
        (await app.inject({ method: 'GET', url: '/v1/me', headers: current.headers })).statusCode,
      ).toBe(200);

      expect((await login(TEST_PASSWORD)).status).toBe(401);
      expect((await login(NEW_PASSWORD)).status).toBe(200);
    });

    it('a sessão atual continua mesmo depois de renovada (mesma família)', async () => {
      const first = await login();
      const renewed = await refresh(first.refresh);
      const access = renewed.json<{ access_token: string }>().access_token;
      const cookie = parseSetCookie(renewed.headers['set-cookie']).value;

      const res = await patch(
        { authorization: `Bearer ${access}` },
        { current_password: TEST_PASSWORD, new_password: NEW_PASSWORD },
      );

      expect(res.statusCode).toBe(200);
      expect((await refresh(cookie)).statusCode).toBe(200);
    });

    it('senha atual errada → 401 INVALID_CREDENTIALS e nada muda', async () => {
      const current = await login();
      const other = await login();

      const res = await patch(current.headers, {
        display_name: 'Ana Souza',
        current_password: 'senha-errada-123',
        new_password: NEW_PASSWORD,
      });

      expect(res.statusCode).toBe(401);
      expect(res.json<ErrorBody>().error.code).toBe('INVALID_CREDENTIALS');
      expect((await profile()).display_name).toBe('Usuário de teste');
      expect((await refresh(other.refresh)).statusCode).toBe(200);
      expect((await login(TEST_PASSWORD)).status).toBe(200);
    });

    it('só um dos campos de senha → 400 apontando o que falta', async () => {
      const headers = await tokenWithoutSession(ana);
      expect400(await patch(headers, { current_password: TEST_PASSWORD }), 'new_password');
      expect400(await patch(headers, { new_password: NEW_PASSWORD }), 'current_password');
    });

    it('senha nova fora da regra do cadastro (10 a 128) → 400', async () => {
      const headers = await tokenWithoutSession(ana);
      expect400(
        await patch(headers, { current_password: TEST_PASSWORD, new_password: 'curta' }),
        'new_password',
      );
      expect400(
        await patch(headers, { current_password: TEST_PASSWORD, new_password: 'x'.repeat(129) }),
        'new_password',
      );
      expect((await login(TEST_PASSWORD)).status).toBe(200);
    });

    it('access token sem sessão (sem sid): a troca derruba todas as sessões', async () => {
      const other = await login();

      const res = await patch(await tokenWithoutSession(ana), {
        current_password: TEST_PASSWORD,
        new_password: NEW_PASSWORD,
      });

      expect(res.statusCode).toBe(200);
      expect((await refresh(other.refresh)).statusCode).toBe(401);
    });

    it('não mexe nas sessões de outro usuário', async () => {
      await makeRegisteredUser({ email: 'bia@exemplo.com' });
      const bia = await app.inject({
        method: 'POST',
        url: '/v1/auth/login',
        payload: { email: 'bia@exemplo.com', password: TEST_PASSWORD },
        remoteAddress: '10.16.1.1',
      });
      const biaRefresh = parseSetCookie(bia.headers['set-cookie']).value;

      await patch((await login()).headers, {
        current_password: TEST_PASSWORD,
        new_password: NEW_PASSWORD,
      });

      expect((await refresh(biaRefresh)).statusCode).toBe(200);
    });
  });
});
