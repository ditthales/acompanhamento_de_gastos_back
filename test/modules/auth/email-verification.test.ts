import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import type { MemoryMailer } from '../../../src/lib/mailer/memory.js';
import { createInvite } from '../../../src/modules/auth/invites.js';
import { buildTestApp } from '../../helpers/app.js';
import { asOwner, resetDb } from '../../helpers/db.js';

const EMAIL = 'ana@exemplo.com';
const BODY = { email: EMAIL, password: 'uma-senha-longa', display_name: 'Ana' };

interface ErrorBody {
  error: { code: string; details?: { issue: string; seconds?: number }[] };
}
interface Session {
  access_token: string;
  user: { email_verified_at: string | null };
}

describe('confirmar o e-mail (BE-148)', () => {
  let app: App;
  let mailer: MemoryMailer;
  let auth: { authorization: string };

  const start = async (mode?: string) => {
    app = await buildTestApp({ REGISTRATION_MODE: mode });
    await app.ready();
    mailer = app.mailer as MemoryMailer;
  };
  const post = (url: string, payload?: object, headers = {}) =>
    app.inject({ method: 'POST', url, headers, ...(payload ? { payload } : {}) });
  const register = async (patch = {}) => {
    const res = await post('/v1/auth/register', { ...BODY, ...patch });
    expect(res.statusCode).toBe(201);
    const session = res.json<Session>();
    auth = { authorization: `Bearer ${session.access_token}` };
    return session;
  };
  const verify = (token: string) => post('/v1/auth/email/verify', { token });
  const resend = () => post('/v1/me/email/resend', undefined, auth);
  const verifiedAt = async () =>
    (await app.inject({ url: '/v1/me', headers: auth })).json<Session['user']>().email_verified_at;

  const links = async () => {
    await app.outbox.flush();
    return mailer.sent
      .map((m) => /http:\/\/localhost:5173\/confirmar-email#token=([\w-]{43})\s/.exec(m.text)?.[1])
      .filter((t) => t !== undefined);
  };
  const lastToken = async () => (await links()).at(-1)!;
  /** Envelhece os links, como se `interval` tivesse passado. */
  const age = (interval: string) =>
    asOwner(
      `WITH u AS (UPDATE users SET created_at = created_at - $1::interval)
       UPDATE user_tokens SET created_at = created_at - $1::interval,
                              expires_at = expires_at - $1::interval`,
      [interval],
    );
  const expectInvalid = async (token: string) => {
    const res = await verify(token);
    expect([res.statusCode, res.json<ErrorBody>().error.code]).toEqual([400, 'INVALID_TOKEN']);
  };
  const expectWait = async (min: number, max: number) => {
    const res = await resend();
    expect(res.statusCode).toBe(429);
    const { code, details } = res.json<ErrorBody>().error;
    expect(code).toBe('RATE_LIMITED');
    expect(details).toMatchObject([{ issue: 'retry_after' }]);
    const seconds = details![0]!.seconds!;
    expect(seconds).toBeGreaterThan(min);
    expect(seconds).toBeLessThanOrEqual(max);
    expect(res.headers['retry-after']).toBe(String(seconds));
  };

  beforeEach(resetDb);
  afterEach(async () => {
    await app.close();
  });

  it('o cadastro manda o link; clicar confirma, e repetir também dá 204', async () => {
    await start();
    expect((await register()).user.email_verified_at).toBeNull();
    expect(await verifiedAt()).toBeNull();

    const token = await lastToken();
    const res = await verify(token);
    expect([res.statusCode, res.body]).toEqual([204, '']);
    const at = await verifiedAt();
    expect(Date.parse(at!)).toBeGreaterThan(Date.now() - 60_000);

    await age('10 days');
    expect((await verify(token)).statusCode).toBe(204);
    expect(await verifiedAt()).toBe(at);
  });

  it('dois cliques simultâneos: os dois dão certo', async () => {
    await start();
    await register();
    const token = await lastToken();
    const results = await Promise.all([1, 2, 3].map(() => verify(token)));
    expect(results.map((r) => r.statusCode)).toEqual([204, 204, 204]);
  });

  it('cadastro que falha não manda link', async () => {
    await start();
    await register();
    expect((await post('/v1/auth/register', BODY)).statusCode).toBe(409);
    expect(await links()).toHaveLength(1);
  });

  it('vale 3 dias', async () => {
    await start();
    await register();
    const token = await lastToken();
    await age('71 hours 59 minutes');
    expect((await verify(token)).statusCode).toBe(204);

    await register({ email: 'bia@exemplo.com' });
    const late = await lastToken();
    await age('72 hours');
    await expectInvalid(late);
    expect(await verifiedAt()).toBeNull();
  });

  it('INVALID_TOKEN: inventado, de recuperação de senha, de usuário excluído', async () => {
    await start();
    await register();
    await expectInvalid('inventado');
    const token = await lastToken();
    await asOwner(`UPDATE user_tokens SET purpose = 'password_reset'`);
    await expectInvalid(token);
    await asOwner(`UPDATE user_tokens SET purpose = 'email_verification'`);
    await asOwner('UPDATE users SET deleted_at = now()');
    await expectInvalid(token);
  });

  it('reenviar cancela o link anterior', async () => {
    await start();
    await register();
    const first = await lastToken();
    await age('1 minute');
    expect((await resend()).statusCode).toBe(204);
    const second = await lastToken();
    expect(second).not.toBe(first);
    await expectInvalid(first);
    expect((await verify(second)).statusCode).toBe(204);
  });

  it('reenvio: 1 por minuto e 5 por dia, sem contar o do cadastro no dia', async () => {
    await start();
    await register();
    await expectWait(50, 60);
    for (let i = 0; i < 5; i++) {
      await age('1 minute');
      expect((await resend()).statusCode).toBe(204);
    }
    await age('1 minute');
    // O primeiro dos 5 saiu há 5 minutos.
    await expectWait(86_400 - 5 * 60 - 10, 86_400 - 5 * 60);
    expect(await links()).toHaveLength(6);

    await age('23 hours 55 minutes');
    expect((await resend()).statusCode).toBe(204);
  });

  it('pedidos simultâneos não furam o limite', async () => {
    await start();
    await register();
    await age('1 minute');
    const results = await Promise.all([1, 2, 3, 4].map(resend));
    expect(results.map((r) => r.statusCode).sort()).toEqual([204, 429, 429, 429]);
  });

  it('já confirmado: reenviar dá 204 sem mandar nada; sem login, 401', async () => {
    await start();
    await register();
    await verify(await lastToken());
    expect((await resend()).statusCode).toBe(204);
    expect(await links()).toHaveLength(1);
    expect((await post('/v1/me/email/resend')).statusCode).toBe(401);
  });

  it('convite preso ao e-mail já confirma, sem link; convite aberto manda o link', async () => {
    await start('invite');
    const bound = await register({ invite_code: await createInvite(EMAIL) });
    expect(bound.user.email_verified_at).not.toBeNull();
    expect(await links()).toHaveLength(0);

    const open = await register({
      email: 'bia@exemplo.com',
      invite_code: await createInvite(undefined),
    });
    expect(open.user.email_verified_at).toBeNull();
    expect(await links()).toHaveLength(1);
  });

  it('trocar a senha pelo link também confirma', async () => {
    await start();
    await register();
    await post('/v1/auth/password/forgot', { email: EMAIL });
    await expect
      .poll(async () => {
        await app.outbox.flush();
        return mailer.sent.length;
      })
      .toBe(2);
    const token = /redefinir-senha#token=([\w-]+)/.exec(mailer.sent[1]!.text)![1]!;
    const res = await post('/v1/auth/password/reset', { token, new_password: 'senha-bem-nova' });
    expect(res.statusCode).toBe(204);
    expect(await verifiedAt()).not.toBeNull();
  });
});
