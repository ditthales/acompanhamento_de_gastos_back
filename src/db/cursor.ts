import type { QueryResultRow } from 'pg';
import type { Tx } from './tx.js';

/** Linhas por ida ao banco: é o que fica na memória de cada vez. */
export const BATCH_ROWS = 500;

/**
 * Lê o resultado de `sql` em lotes, com um cursor do banco, sem montar tudo na memória (BE-149). Um por
 * vez em cada transação.
 */
export async function* readInBatches<R extends QueryResultRow>(
  tx: Tx,
  sql: string,
  params: unknown[],
): AsyncGenerator<R[]> {
  await tx.query(`DECLARE batches NO SCROLL CURSOR FOR ${sql}`, params);
  for (;;) {
    const { rows } = await tx.query<R>(`FETCH ${BATCH_ROWS} FROM batches`);
    if (rows.length > 0) yield rows;
    if (rows.length < BATCH_ROWS) break;
  }
  await tx.query('CLOSE batches');
}
