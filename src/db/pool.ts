import pg from 'pg';
import type { Config } from '../config.js';

/**
 * Pool do `pg` conectado como `app_user` (sem BYPASSRLS).
 *
 * Só pode ser importado em `src/db/**` e `src/modules/auth/**` (regra de lint).
 * O resto do código usa `withUserTx()` de `./tx.ts`.
 *
 * TODO(BE-004): conexão, tratamento de erros do pool e uso por `withUserTx`.
 */
let pool: pg.Pool | undefined;

export function initPool(config: Pick<Config, 'databaseUrl' | 'dbPoolSize'>): pg.Pool {
  pool ??= new pg.Pool({ connectionString: config.databaseUrl, max: config.dbPoolSize });
  return pool;
}

export function getPool(): pg.Pool {
  if (!pool) throw new Error('Pool não inicializado: chame initPool(config) antes.');
  return pool;
}

export async function closePool(): Promise<void> {
  const current = pool;
  pool = undefined;
  await current?.end();
}
