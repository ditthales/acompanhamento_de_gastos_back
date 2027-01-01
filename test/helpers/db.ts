import pg from 'pg';
import { afterAll } from 'vitest';
import { workerDb } from './worker-db.js';

/** Pool como app_owner: ignora RLS. Só para preparar e limpar dados nos testes. */
const ownerPool = new pg.Pool({ connectionString: workerDb('migrationDatabaseUrl'), max: 2 });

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

/**
 * Tabelas com o gatilho de ciclo fechado (BE-064, migração 007; BE-112, 010; BE-114, 011; BE-120, 014;
 * BE-123, 015).
 */
const CYCLE_GUARDED = [
  'transactions',
  'transaction_shares',
  'account_statements',
  'settlements',
  'balance_carryovers',
  'person_cycle_agreements',
  'budgets',
  'budget_closures',
  'goal_cycle_plans',
  'goal_movements',
];

/**
 * Como `asOwner`, mas com o gatilho de ciclo fechado (BE-064) desligado durante o comando, numa
 * transação. Só para montar histórico de ciclos `closed` nos testes (dados que, na vida real,
 * foram gravados antes do fechamento). O `ALTER TABLE ... DISABLE TRIGGER` vale só dentro da
 * transação, que o religa antes do COMMIT.
 */
export async function asOwnerUnguarded<R extends pg.QueryResultRow = pg.QueryResultRow>(
  sql: string,
  params: unknown[] = [],
): Promise<pg.QueryResult<R>> {
  const client = await ownerPool.connect();
  try {
    await client.query('BEGIN');
    for (const t of CYCLE_GUARDED) {
      await client.query(`ALTER TABLE ${t} DISABLE TRIGGER ${t}_cycle_guard`);
    }
    const result = await client.query<R>(sql, params);
    for (const t of CYCLE_GUARDED) {
      await client.query(`ALTER TABLE ${t} ENABLE TRIGGER ${t}_cycle_guard`);
    }
    await client.query('COMMIT');
    return result;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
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
  const client = new pg.Client({ connectionString: workerDb('databaseUrl') });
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
