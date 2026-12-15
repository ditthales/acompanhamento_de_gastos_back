import pg from 'pg';
import type { Config } from '../config.js';

// bigint (int8) vem como string por padrão. Todos os valores em centavos cabem em Number
// (|valor| ≤ 10^11 < 2^53), então convertemos para number uma vez, aqui.
pg.types.setTypeParser(pg.types.builtins.INT8, (value) => Number(value));
// date: manter 'YYYY-MM-DD' (sem virar Date, que aplicaria o fuso do processo).
pg.types.setTypeParser(pg.types.builtins.DATE, (value) => value);

/**
 * Pool do `pg` conectado como `app_user` (sem BYPASSRLS).
 *
 * Só pode ser importado em `src/db/**` e `src/modules/auth/**` (regra de lint).
 * O resto do código usa `withUserTx()` de `./tx.ts`.
 */
let pool: pg.Pool | undefined;

export function initPool(config: Pick<Config, 'databaseUrl' | 'dbPoolSize'>): pg.Pool {
  pool ??= new pg.Pool({
    connectionString: config.databaseUrl,
    max: config.dbPoolSize,
    application_name: 'gastos-api',
  });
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
