import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { runner } from 'node-pg-migrate';
import type { TestProject } from 'vitest/node';
import { POSTGRES_IMAGE } from './postgres-image.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

declare module 'vitest' {
  export interface ProvidedContext {
    /** Conexão como app_user (sem BYPASSRLS), igual à da API. */
    databaseUrl: string;
    /** Conexão como app_owner (dono das tabelas), para preparação e limpeza. */
    migrationDatabaseUrl: string;
    /** Conexão como superusuário do container. Só para criar papéis de teste. */
    adminDatabaseUrl: string;
  }
}

let container: StartedPostgreSqlContainer | undefined;

export async function setup(project: TestProject) {
  container = await new PostgreSqlContainer(POSTGRES_IMAGE)
    .withCopyFilesToContainer([
      {
        source: path.join(root, 'docker/init.sql'),
        target: '/docker-entrypoint-initdb.d/init.sql',
      },
    ])
    .start();

  const host = container.getHost();
  const port = container.getPort();
  const databaseUrl = `postgres://app_user:app_user_dev@${host}:${port}/gastos`;
  const migrationDatabaseUrl = `postgres://app_owner:app_owner_dev@${host}:${port}/gastos`;
  const adminDatabaseUrl = `postgres://${container.getUsername()}:${container.getPassword()}@${host}:${port}/gastos`;

  await runner({
    databaseUrl: migrationDatabaseUrl,
    dir: path.join(root, 'migrations'),
    migrationsTable: 'pgmigrations',
    direction: 'up',
    count: Infinity,
    log: () => {},
  });

  project.provide('databaseUrl', databaseUrl);
  project.provide('migrationDatabaseUrl', migrationDatabaseUrl);
  project.provide('adminDatabaseUrl', adminDatabaseUrl);
}

export async function teardown() {
  await container?.stop();
}
