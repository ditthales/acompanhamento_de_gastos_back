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

/**
 * `onError` recebe a queda de uma conexão que não estava no meio de uma consulta (banco reiniciado,
 * por exemplo). O pool já a descarta e abre outra; sem alguém ouvindo, o Node derrubaria a API.
 */
export function initPool(
  config: Pick<Config, 'databaseUrl' | 'dbPoolSize'>,
  onError: (err: Error) => void = () => {},
): pg.Pool {
  if (pool) return pool;
  pool = new pg.Pool({
    connectionString: config.databaseUrl,
    max: config.dbPoolSize,
    application_name: 'gastos-api',
    // BE-160: compilar a consulta (JIT) levava mais de 1 s nas listas, que rodam em décimos disso.
    options: '-c jit=off',
  });
  pool.on('error', onError);
  // Conexão em uso, entre duas consultas: aí o aviso não chega ao pool, e a próxima consulta falha.
  pool.on('connect', (client) => client.on('error', () => {}));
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
