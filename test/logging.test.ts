import { Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.js';
import { logError, logUrl } from '../src/lib/logging.js';
import { login, testConfig } from './helpers/app.js';
import { resetDb } from './helpers/db.js';
import { makeRegisteredUser, TEST_PASSWORD } from './helpers/factories.js';

interface LogLine {
  level: number;
  msg: string;
  reqId?: string;
  route?: string;
  status?: number;
  ms?: number;
  user_id?: string;
  req?: Record<string, unknown>;
  res?: Record<string, unknown>;
  err?: { message?: string; stack?: string };
}

const USER = '00000000-0000-4000-8000-0000000000aa';

/** O texto sem o relógio: uma duração de 2.987654 ms não é um valor em dinheiro (BE-196). */
const withoutClock = (text: string) => text.replace(/"(time|ms|responseTime)":[\d.e-]+/g, '"$1":0');

describe('logs (BE-010)', () => {
  let app: App;
  let raw: string;
  let lines: LogLine[];

  beforeEach(async () => {
    raw = '';
    lines = [];
    const stream = new Writable({
      write(chunk: Buffer, _enc, cb) {
        raw += chunk.toString();
        for (const line of chunk.toString().split('\n').filter(Boolean)) {
          lines.push(JSON.parse(line) as LogLine);
        }
        cb();
      },
    });
    app = await buildApp(testConfig({ LOG_LEVEL: 'info' }), { logStream: stream });
    app.get('/v1/teste', { schema: { summary: 'teste', tags: ['me'] } }, () => ({
      amount_cents: 987654,
    }));
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  it('log de um login não contém a senha, o Authorization nem o cookie', async () => {
    await resetDb();
    const { email } = await makeRegisteredUser({ email: 'ana@exemplo.com' });
    const res = await app.inject({
      method: 'POST',
      url: '/v1/auth/login?email=ana%40exemplo.com',
      headers: {
        authorization: 'Bearer token-que-nao-pode-vazar',
        cookie: 'refresh_token=cookie-que-nao-pode-vazar',
      },
      payload: { email, password: TEST_PASSWORD },
    });
    expect(res.statusCode).toBe(200);
    expect(raw.length).toBeGreaterThan(0);

    const refresh = /refresh_token_[0-9a-f-]+=([^;]+)/.exec(String(res.headers['set-cookie']))?.[1];
    const access = res.json<{ access_token: string }>().access_token;
    expect(refresh).toBeDefined();
    for (const secret of [
      TEST_PASSWORD,
      'token-que-nao-pode-vazar',
      'cookie-que-nao-pode-vazar',
      refresh!, // Set-Cookie da resposta
      access, // corpo da resposta
      'ana%40exemplo.com', // query string em /v1/auth/*
    ]) {
      expect(raw, secret).not.toContain(secret);
    }

    const completed = lines.find((l) => l.msg === 'request completed');
    expect(completed).toMatchObject({ route: '/v1/auth/login', status: 200 });
    expect(completed?.req ?? {}).toEqual({});
  });

  it('a linha de fim de requisição tem método, rota, status, duração, request_id e user_id', async () => {
    const auth = await login({ id: USER });
    await app.inject({
      method: 'GET',
      url: '/v1/teste',
      headers: { ...auth, 'x-request-id': 'req-log-1' },
    });

    const incoming = lines.find((l) => l.msg === 'incoming request');
    expect(incoming).toMatchObject({ reqId: 'req-log-1' });
    expect(incoming?.req).toEqual({ id: 'req-log-1', method: 'GET', url: '/v1/teste' });

    const completed = lines.find((l) => l.msg === 'request completed');
    expect(completed).toMatchObject({
      reqId: 'req-log-1',
      route: '/v1/teste',
      status: 200,
      user_id: USER,
      res: { statusCode: 200 },
    });
    expect(typeof completed?.ms).toBe('number');

    // Nada do corpo da resposta (valores financeiros) nem do token.
    expect(withoutClock(raw)).not.toContain('987654');
    expect(raw).not.toContain(auth.authorization.slice(7));
  });

  it('erro 5xx sai com a pilha e o reqId, sem corpo nem dados do banco (BE-144)', async () => {
    app = await buildApp(testConfig({ LOG_LEVEL: 'info' }), {
      logStream: new Writable({
        write(chunk: Buffer, _enc, cb) {
          raw += chunk.toString();
          lines.push(JSON.parse(chunk.toString()) as LogLine);
          cb();
        },
      }),
    });
    app.post(
      '/v1/quebra',
      { config: { public: true }, schema: { summary: 'teste', tags: ['me'] } },
      () => {
        throw Object.assign(new Error('quebrou'), { code: 'XX000', detail: 'linha 987654' });
      },
    );
    const res = await app.inject({
      method: 'POST',
      url: '/v1/quebra?q=farmacia',
      headers: { 'x-request-id': 'req-log-5' },
      payload: { description: 'Presente da Ana', amount_cents: 123456 },
    });
    expect(res.statusCode).toBe(500);
    const line = lines.find((l) => l.msg === 'erro não tratado');
    expect(line).toMatchObject({ level: 50, reqId: 'req-log-5', err: { message: 'quebrou' } });
    expect(line?.err?.stack).toContain('logging.test.ts');
    expect(withoutClock(raw)).not.toMatch(/farmacia|Presente|123456|987654/);
  });

  it('objeto logado à mão também tem os campos sensíveis apagados', () => {
    app.log.info(
      { user: { email: 'ana@exemplo.com', password: 'apagar-1', new_password: 'apagar-2' } },
      'teste',
    );
    expect(raw).not.toContain('apagar-1');
    expect(raw).not.toContain('apagar-2');
    expect(raw).not.toContain('ana@exemplo.com');
    expect(raw).toContain('teste');
  });
});

describe('logUrl', () => {
  it('tira o token do convite (BE-182)', () => {
    expect(logUrl('/v1/invitations/segredo')).toBe('/v1/invitations/…');
    expect(logUrl('/v1/workspaces/1/invitations/2')).toBe('/v1/workspaces/1/invitations/2');
  });

  it('tira a query string: a busca traz a descrição do lançamento', () => {
    expect(logUrl('/v1/auth/login?x=1')).toBe('/v1/auth/login');
    expect(logUrl('/v1/workspaces/1/transactions?q=farmacia')).toBe(
      '/v1/workspaces/1/transactions',
    );
  });
});

describe('logError (BE-144)', () => {
  const pgError = (message: string, fields: object) => Object.assign(new Error(message), fields);

  it('não leva a linha do banco que vem no detail', () => {
    const err = pgError('null value in column "name" of relation "accounts"', {
      code: '23502',
      detail: 'Failing row contains (Farmácia, 12990).',
      where: 'unnamed portal parameter $1 = 12990',
      table: 'accounts',
      column: 'name',
    });
    const log = logError(err);
    expect(log).toMatchObject({ type: 'Error', code: '23502', table: 'accounts', column: 'name' });
    expect(log.message).toBe(err.message);
    expect(log.stack).toContain('logging.test.ts');
    expect(JSON.stringify(log)).not.toMatch(/Farmácia|12990/);
  });

  it('esconde o valor citado na mensagem de dado inválido', () => {
    const log = logError(
      pgError('invalid input syntax for type integer: "Farmácia"', { code: '22P02' }),
    );
    expect(log.message).toBe('invalid input syntax for type integer: "…"');
    expect(JSON.stringify(log)).not.toContain('Farmácia');
  });
});
