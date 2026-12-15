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

/**
 * Abre uma conexão como app_user (sem BYPASSRLS, igual à API), inicia uma transação com
 * `app.user_id = userId` (nada, se `null`) e entrega o cliente para `fn`. Sempre faz ROLLBACK
 * no fim.
 */
export async function asAppUser<T>(
  userId: string | null,
  fn: (client: pg.Client) => Promise<T>,
): Promise<T> {
  const client = new pg.Client({ connectionString: inject('databaseUrl') });
  await client.connect();
  try {
    await client.query('BEGIN');
    if (userId !== null) {
      await client.query(`SELECT set_config('app.user_id', $1, true)`, [userId]);
    }
    return await fn(client);
  } finally {
    await client.query('ROLLBACK').catch(() => {});
    await client.end();
  }
}
