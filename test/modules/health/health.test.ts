import net from 'node:net';
import { performance } from 'node:perf_hooks';
import { Writable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../../../src/app.js';
import { APP_VERSION, buildVersion } from '../../../src/lib/version.js';
import pkg from '../../../package.json' with { type: 'json' };
import { buildTestApp, testConfig } from '../../helpers/app.js';

describe('GET /health (BE-008)', () => {
  let app: App | undefined;
  const cleanups: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()?.();
    await app?.close();
    app = undefined;
  });

  it('a versão vem do package.json', () => {
    expect(APP_VERSION).toBe(pkg.version);
  });

  it('na imagem publicada, a versão traz o commit (BE-142)', () => {
    expect(buildVersion('3f48a2bb616c9a544f212e2a0b4d0531e64ef172')).toBe(
      `${pkg.version}+3f48a2bb616c`,
    );
    expect(buildVersion(undefined)).toBe(pkg.version);
    expect(buildVersion('')).toBe(pkg.version);
  });

  it('banco de pé: 200 { status: ok, db: ok, version }', async () => {
    app = await buildTestApp();
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok', db: 'ok', version: pkg.version });
  });

  it('é pública: sem Authorization ou com token inválido não dá 401', async () => {
    app = await buildTestApp();
    const semToken = await app.inject({ method: 'GET', url: '/health' });
    expect(semToken.statusCode).toBe(200);
    const tokenRuim = await app.inject({
      method: 'GET',
      url: '/health',
      headers: { authorization: 'Bearer nao-e-um-jwt' },
    });
    expect(tokenRuim.statusCode).toBe(200);
  });

  it('banco numa porta fechada: 503 { status: degraded, db: error } em menos de 1,5 s', async () => {
    const port = await closedPort();
    app = await buildTestApp({ DATABASE_URL: `postgres://app_user:x@127.0.0.1:${port}/gastos` });
    await app.ready();

    const start = performance.now();
    const res = await app.inject({ method: 'GET', url: '/health' });
    const elapsed = performance.now() - start;

    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ status: 'degraded', db: 'error', version: pkg.version });
    expect(elapsed).toBeLessThan(1500);
  });

  it('banco que aceita a conexão e não responde: 503 em menos de 1,5 s', async () => {
    // Servidor TCP que aceita e fica mudo: o pool.connect() ficaria esperando para sempre.
    const sockets = new Set<net.Socket>();
    const server = net.createServer((socket) => sockets.add(socket));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as net.AddressInfo;
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          for (const s of sockets) s.destroy();
          server.close(() => resolve());
        }),
    );

    app = await buildTestApp({ DATABASE_URL: `postgres://app_user:x@127.0.0.1:${port}/gastos` });
    await app.ready();

    const start = performance.now();
    const res = await app.inject({ method: 'GET', url: '/health' });
    const elapsed = performance.now() - start;

    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ status: 'degraded', db: 'error' });
    expect(elapsed).toBeGreaterThanOrEqual(900);
    expect(elapsed).toBeLessThan(1500);
  });

  it('log de acesso do /health sai em debug, o das outras rotas em info', async () => {
    const lines: { level: number; msg: string; req?: { url?: string } }[] = [];
    const stream = new Writable({
      write(chunk: Buffer, _enc, cb) {
        for (const line of chunk.toString().split('\n').filter(Boolean)) {
          lines.push(JSON.parse(line) as (typeof lines)[number]);
        }
        cb();
      },
    });
    app = await buildApp(testConfig({ LOG_LEVEL: 'debug' }), { logStream: stream });

    await app.inject({ method: 'GET', url: '/health' });
    await app.inject({ method: 'GET', url: '/nao-existe' });

    const access = lines.filter((l) => ['incoming request', 'request completed'].includes(l.msg));
    const DEBUG = 20;
    const INFO = 30;
    // Duas linhas por requisição: as duas primeiras são do /health.
    expect(access.map((l) => l.level)).toEqual([DEBUG, DEBUG, INFO, INFO]);
    expect(access[0]?.req?.url).toBe('/health');
    expect(access[2]?.req?.url).toBe('/nao-existe');
  });
});

/** Uma porta TCP local em que ninguém escuta. */
async function closedPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}
