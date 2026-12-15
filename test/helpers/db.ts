import pg from 'pg';
import { afterAll, inject } from 'vitest';

/** Pool como app_owner: ignora RLS. Só para preparar e limpar dados nos testes. */
const ownerPool = new pg.Pool({ connectionString: inject('migrationDatabaseUrl'), max: 2 });

afterAll(async () => {
  await ownerPool.end();
});

/** Executa SQL como dono das tabelas (sem RLS). */
export async function asOwner<R extends pg.QueryResultRow = pg.QueryResultRow>(
  sql: string,
  params: unknown[] = [],
): Promise<pg.QueryResult<R>> {
  return ownerPool.query<R>(sql, params);
}

/** Esvazia todas as tabelas do schema public (menos a de controle de migrações). */
export async function resetDb(): Promise<void> {
  const { rows } = await asOwner<{ tablename: string }>(
    `SELECT tablename FROM pg_tables
      WHERE schemaname = 'public' AND tablename <> 'pgmigrations'`,
  );
  if (rows.length === 0) return;
  const tables = rows.map(({ tablename }) => `public."${tablename}"`).join(', ');
  await asOwner(`TRUNCATE ${tables} RESTART IDENTITY CASCADE`);
}
