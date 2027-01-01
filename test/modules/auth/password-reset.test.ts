import { Client } from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { App } from '../../../src/app.js';
import type { MemoryMailer } from '../../../src/lib/mailer/memory.js';
import { hashRefreshToken } from '../../../src/modules/auth/session.js';
import { buildTestApp } from '../../helpers/app.js';
import { parseSetCookie } from '../../helpers/cookies.js';
import { asOwner, resetDb } from '../../helpers/db.js';
import { makeRegisteredUser, TEST_PASSWORD } from '../../helpers/factories.js';
import { workerDb } from '../../helpers/worker-db.js';

const EMAIL = 'ana@exemplo.com';
const OTHER_EMAIL = 'bia@exemplo.com';
const NEW_PASSWORD = 'outra-senha-bem-longa';

describe('recuperar a senha (BE-147)', () => {
  let app: App;
  let mailer: MemoryMailer;
  let ip = 0;

  beforeEach(async () => {
    await resetDb();
    await makeRegisteredUser({ email: EMAIL });
    app = await buildTestApp();
    await app.ready();
    mailer = app.mailer as MemoryMailer;
  });

  afterEach(async () => {
    await app.close();
  });

  const post = (url: string, payload: object, remoteAddress = `10.5.0.${++ip % 250}`) =>
    app.inject({ method: 'POST', url: `/v1/auth/${url}`, payload, remoteAddress });
  const login = (password: string, email = EMAIL) => post('login', { email, password });
  const reset = (token: string, new_password = NEW_PASSWORD) =>
    post('password/reset', { token, new_password });
  const code = (res: { json: () => unknown }) =>
    (res.json() as { error: { code: string } }).error.code;

  const tokenCount = async () =>
    (await asOwner<{ n: number }>('SELECT count(*)::int AS n FROM user_tokens')).rows[0]!.n;

  /** Pede a troca e espera o trabalho que continua depois da resposta. */
  const forgot = async (email = EMAIL) => {
    const before = await tokenCount();
    const res = await post('password/forgot', { email });
    expect(res.statusCode).toBe(202);
    await vi.waitFor(async () => expect(await tokenCount()).toBe(before + 1));
  };
  const lastToken = async () => {
    await app.outbox.flush();
    const mail = mailer.sent.findLast((m) => m.text.includes('#token='));
    return /http:\/\/localhost:5173\/redefinir-senha#token=([\w-]{43})\s/.exec(mail!.text)![1]!;
  };
  const requestToken = async (email = EMAIL) => {
    await forgot(email);
    return lastToken();
  };

  it('caminho completo: a senha nova vale, a antiga não, as sessões caem e chega o aviso', async () => {
    const phone = parseSetCookie((await login(TEST_PASSWORD)).headers['set-cookie']).value;
    const token = await requestToken();

    const res = await reset(token);
    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');

    expect((await login(TEST_PASSWORD)).statusCode).toBe(401);
    expect((await login(NEW_PASSWORD)).statusCode).toBe(200);
    const refresh = await app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      headers: { 'x-requested-with': 'fetch' },
      cookies: { refresh_token: phone },
    });
    expect(refresh.statusCode).toBe(401);

    await app.outbox.flush();
    expect(mailer.sent.map((m) => [m.to, m.subject])).toEqual([
      [EMAIL, 'Troque a senha do Tudo Acertado'],
      [EMAIL, 'A senha do Tudo Acertado foi trocada'],
    ]);
    // Trocar a senha não desconecta os agentes: o aviso leva à lista (BE-166).
    expect(mailer.sent[1]!.text).toContain('http://localhost:5173/configuracoes/agentes');
  });

  it('não mexe na conta dos outros', async () => {
    await makeRegisteredUser({ email: OTHER_EMAIL });
    await login(TEST_PASSWORD, OTHER_EMAIL);
    await reset(await requestToken());
    const { rows } = await asOwner<{ email: string; revoked: boolean }>(
      `SELECT u.email::text, t.revoked_at IS NOT NULL AS revoked
         FROM refresh_tokens t JOIN users u ON u.id = t.user_id`,
    );
    expect(rows).toEqual([{ email: OTHER_EMAIL, revoked: false }]);
    expect((await login(TEST_PASSWORD, OTHER_EMAIL)).statusCode).toBe(200);
  });

  it('desfaz o bloqueio por senhas erradas', async () => {
    for (let i = 0; i < 5; i++) await login('senha-errada');
    expect((await login(TEST_PASSWORD)).statusCode).toBe(429);
    await reset(await requestToken());
    expect((await login(NEW_PASSWORD)).statusCode).toBe(200);
  });

  it('o banco só guarda o hash do token, que vale 1 hora', async () => {
    const token = await requestToken();
    const { rows } = await asOwner<{ token_hash: Buffer; minutes: number }>(
      `SELECT token_hash, round(extract(epoch FROM expires_at - now()) / 60)::int AS minutes
         FROM user_tokens`,
    );
    expect(rows).toEqual([{ token_hash: hashRefreshToken(token), minutes: 60 }]);
  });

  it('INVALID_TOKEN: usado, vencido, cancelado, de outra finalidade, inventado', async () => {
    const used = await requestToken();
    expect((await reset(used)).statusCode).toBe(204);

    const cancelled = await requestToken();
    const current = await requestToken();
    const refused = async (token: string) => {
      const res = await reset(token, 'uma-terceira-senha');
      expect([res.statusCode, code(res)]).toEqual([400, 'INVALID_TOKEN']);
    };
    await refused(used);
    await refused(cancelled);
    await refused('inventado');

    await asOwner(`UPDATE user_tokens SET purpose = 'email_verification' WHERE used_at IS NULL`);
    await refused(current);
    await asOwner(
      `UPDATE user_tokens SET purpose = 'password_reset', expires_at = now() WHERE used_at IS NULL`,
    );
    await refused(current);
    expect((await login(NEW_PASSWORD)).statusCode).toBe(200);
  });

  it('usuário excluído depois de pedir: INVALID_TOKEN', async () => {
    const token = await requestToken();
    await asOwner('UPDATE users SET deleted_at = now()');
    expect(code(await reset(token))).toBe('INVALID_TOKEN');
  });

  it('senha fora da regra do cadastro: 400, e o link continua valendo', async () => {
    const token = await requestToken();
    expect(code(await reset(token, 'curta'))).toBe('VALIDATION_ERROR');
    expect((await reset(token)).statusCode).toBe(204);
  });

  it('e-mail inexistente e usuário excluído: mesma resposta, sem envio', async () => {
    await makeRegisteredUser({ email: OTHER_EMAIL });
    await asOwner('UPDATE users SET deleted_at = now() WHERE email = $1', [OTHER_EMAIL]);
    const shape = async (email: string) => {
      const { statusCode, body, headers } = await post('password/forgot', { email });
      return { statusCode, body, headers: Object.keys(headers).sort() };
    };
    const existing = await shape(EMAIL);
    expect(existing).toMatchObject({ statusCode: 202, body: '' });
    expect(await shape('ninguem@exemplo.com')).toEqual(existing);
    expect(await shape(OTHER_EMAIL)).toEqual(existing);

    await app.close(); // espera os três pedidos
    const { rows } = await asOwner('SELECT to_email::text FROM email_outbox');
    expect(rows).toEqual([{ to_email: EMAIL }]);
  });

  it('responde sem esperar o banco, para o tempo não revelar se a conta existe', async () => {
    const blocker = new Client({ connectionString: workerDb('migrationDatabaseUrl') });
    await blocker.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT 1 FROM auth_credentials FOR UPDATE');
      expect((await post('password/forgot', { email: EMAIL })).statusCode).toBe(202);
      expect(await tokenCount()).toBe(0);
      await blocker.query('ROLLBACK');
      await vi.waitFor(async () => expect(await tokenCount()).toBe(1));
    } finally {
      await blocker.end();
    }
  });

  it('dois resets simultâneos com o mesmo link: só um vale', async () => {
    const token = await requestToken();
    const passwords = ['primeira-senha-nova', 'segunda-senha-nova'];
    const results = await Promise.all(passwords.map((p) => reset(token, p)));
    expect(results.map((r) => r.statusCode).sort()).toEqual([204, 400]);
    const winner = results.findIndex((r) => r.statusCode === 204);
    expect((await login(passwords[winner]!)).statusCode).toBe(200);
    expect((await login(passwords[1 - winner]!)).statusCode).toBe(401);
  });

  it('um refresh no meio da troca não deixa sessão de pé', async () => {
    const phone = parseSetCookie((await login(TEST_PASSWORD)).headers['set-cookie']).value;
    const token = await requestToken();
    // Faz o papel de um refresh que já travou o token e ainda não gravou o próximo.
    const refresh = new Client({ connectionString: workerDb('migrationDatabaseUrl') });
    await refresh.connect();
    try {
      await refresh.query('BEGIN');
      await refresh.query('SELECT 1 FROM refresh_tokens WHERE token_hash = $1 FOR UPDATE', [
        hashRefreshToken(phone),
      ]);
      const pending = reset(token);
      await vi.waitFor(async () => {
        const { rows } = await asOwner('SELECT 1 FROM pg_locks WHERE NOT granted');
        expect(rows).toHaveLength(1);
      });
      await refresh.query(
        `INSERT INTO refresh_tokens (user_id, family_id, token_hash, expires_at)
         SELECT user_id, family_id, '\\x01', expires_at FROM refresh_tokens`,
      );
      await refresh.query('COMMIT');
      expect((await pending).statusCode).toBe(204);
    } finally {
      await refresh.end();
    }
    const { rows } = await asOwner('SELECT 1 FROM refresh_tokens WHERE revoked_at IS NULL');
    expect(rows).toEqual([]);
  });

  it('limite por conta: do 4º pedido na hora em diante, 202 sem envio, e o último link vale', async () => {
    // Juntos, para provar que o limite não é furado por pedidos simultâneos.
    const results = await Promise.all(
      Array.from({ length: 6 }, () => post('password/forgot', { email: EMAIL })),
    );
    expect(results.map((r) => r.statusCode)).toEqual(Array(6).fill(202));
    await app.close();
    expect(await tokenCount()).toBe(3);
    const { rows } = await asOwner('SELECT 1 FROM user_tokens WHERE used_at IS NULL');
    expect(rows).toHaveLength(1);
    expect((await asOwner('SELECT 1 FROM email_outbox')).rows).toHaveLength(3);
  });

  it('o limite por conta zera depois de 1 hora', async () => {
    for (let i = 0; i < 3; i++) await forgot();
    await asOwner(`UPDATE user_tokens SET created_at = now() - interval '61 minutes'`);
    await forgot();
  });

  it('limite por IP: 10 pedidos por hora', async () => {
    const from = (n: number) => post('password/forgot', { email: `x${n}@exemplo.com` }, '10.6.0.1');
    for (let i = 0; i < 10; i++) expect((await from(i)).statusCode).toBe(202);
    const res = await from(10);
    expect([res.statusCode, code(res)]).toEqual([429, 'RATE_LIMITED']);
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(3000);
  });
});
