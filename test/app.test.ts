import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../src/app.js';
import { buildTestApp } from './helpers/app.js';
import { asOwner, resetDb } from './helpers/db.js';

describe('buildApp', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  it('sobe sem rotas e responde 404 para rota desconhecida', async () => {
    const response = await app.inject({ method: 'GET', url: '/nao-existe' });
    expect(response.statusCode).toBe(404);
  });
});

describe('banco de teste (Testcontainers)', () => {
  it('roda PostgreSQL 16 com os papéis app_owner e app_user', async () => {
    const { rows } = await asOwner<{ version: string; bypass: boolean; superuser: boolean }>(
      `SELECT current_setting('server_version_num') AS version,
              r.rolbypassrls AS bypass, r.rolsuper AS superuser
         FROM pg_roles r WHERE r.rolname = 'app_user'`,
    );
    expect(rows).toHaveLength(1);
    expect(Number(rows[0]?.version)).toBeGreaterThanOrEqual(160000);
    expect(rows[0]?.bypass).toBe(false);
    expect(rows[0]?.superuser).toBe(false);
  });
});
