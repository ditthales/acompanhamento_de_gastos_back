import { Writable } from 'node:stream';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { buildApp, type App } from '../../src/app.js';
import { getPool } from '../../src/db/pool.js';
import { testConfig } from '../helpers/app.js';

let app: App;
let raw = '';

beforeEach(async () => {
  raw = '';
  const logStream = new Writable({
    write(chunk: Buffer, _enc, cb) {
      raw += chunk.toString();
      cb();
    },
  });
  app = await buildApp(testConfig({ LOG_LEVEL: 'info' }), { logStream });
});

afterEach(async () => {
  await app.close();
});

/** Derruba as outras conexões da API, como um reinício do banco. */
const killOthers = (pids: number[]) =>
  getPool().query('SELECT pg_terminate_backend(pid) FROM unnest($1::int[]) AS pid', [pids]);
const pidOf = async (client: { query: (sql: string) => Promise<{ rows: unknown[] }> }) =>
  ((await client.query('SELECT pg_backend_pid() AS pid')).rows[0] as { pid: number }).pid;

it('conexão parada que cai não derruba a API, e o log não leva a configuração (BE-144)', async () => {
  const idle = await getPool().connect();
  const other = await getPool().connect();
  const pid = await pidOf(idle);
  idle.release();
  await other.query('SELECT pg_terminate_backend($1)', [pid]);
  other.release();

  await expect.poll(() => raw).toContain('conexão com o banco caiu');
  expect(raw).toContain('57P01');
  expect(raw).not.toContain('connectionParameters');
  expect((await app.inject('/health')).statusCode).toBe(200);
});

it('conexão em uso que cai entre duas consultas também não', async () => {
  const client = await getPool().connect();
  await killOthers([await pidOf(client)]);
  await expect
    .poll(() =>
      client.query('SELECT 1').then(
        () => 'ok',
        () => 'caiu',
      ),
    )
    .toBe('caiu');
  client.release(true);
  expect((await app.inject('/health')).statusCode).toBe(200);
});
