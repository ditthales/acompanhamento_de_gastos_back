import type { QueryConfig } from 'pg';
import { getPool } from './pool.js';

/** Tempo máximo para o banco responder ao healthcheck (BE-008). */
export const DB_PING_TIMEOUT_MS = 1000;

/**
 * `SELECT 1` direto no pool, sem transação nem usuário, para o `GET /health` (BE-008). Fica em
 * `src/db/**` porque o pool só pode ser importado aqui (regra de lint do BE-004).
 *
 * Devolve `'error'` em até `timeoutMs` mesmo que `pool.connect()` fique esperando (pool esgotado
 * ou banco inacessível): o `Promise.race` responde no prazo e o `query_timeout` impede que a
 * consulta fique pendurada depois.
 */
export async function pingDb(timeoutMs = DB_PING_TIMEOUT_MS): Promise<'ok' | 'error'> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<'error'>((resolve) => {
    timer = setTimeout(() => resolve('error'), timeoutMs);
  });
  try {
    return await Promise.race([
      getPool()
        // query_timeout por consulta existe no pg, mas falta nos tipos de QueryConfig.
        .query({ text: 'SELECT 1', query_timeout: timeoutMs } as QueryConfig)
        .then(() => 'ok' as const),
      timeout,
    ]);
  } catch {
    return 'error';
  } finally {
    clearTimeout(timer);
  }
}
