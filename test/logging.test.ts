import { Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.js';
import { logUrl } from '../src/lib/logging.js';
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
}

const USER = '00000000-0000-4000-8000-0000000000aa';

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

    const refresh = /refresh_token=([^;]+)/.exec(String(res.headers['set-cookie']))?.[1];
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
    expect(raw).not.toContain('987654');
    expect(raw).not.toContain(auth.authorization.slice(7));
  });

  it('objeto logado à mão também tem os campos sensíveis apagados', () => {
    app.log.info(
      { user: { email: 'ana@exemplo.com', password: 'apagar-1', new_password: 'apagar-2' } },
      'teste',
    );
    expect(raw).not.toContain('apagar-1');
    expect(raw).not.toContain('apagar-2');
    expect(raw).toContain('ana@exemplo.com');
  });
});

describe('logUrl', () => {
  it('tira a query string só em /v1/auth/*', () => {
    expect(logUrl('/v1/auth/login?x=1')).toBe('/v1/auth/login');
    expect(logUrl('/v1/workspaces/1/transactions?cursor=abc')).toBe(
      '/v1/workspaces/1/transactions?cursor=abc',
    );
  });
});
