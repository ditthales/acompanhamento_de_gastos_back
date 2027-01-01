import { inject } from 'vitest';

type DatabaseUrl = 'databaseUrl' | 'migrationDatabaseUrl' | 'adminDatabaseUrl';

/** Nome do banco de um processo do Vitest (BE-219). O `global-setup.ts` cria um para cada. */
export const workerDatabase = (worker: number | string) => `gastos_w${worker}`;

/**
 * Endereço do banco deste processo. Os arquivos de teste rodam em paralelo e cada processo esvazia só o
 * próprio banco: nunca use `inject('databaseUrl')` direto, que aponta para o modelo das cópias.
 */
export function workerDb(key: DatabaseUrl): string {
  const url = new URL(inject(key));
  url.pathname = `/${workerDatabase(process.env.VITEST_POOL_ID ?? '1')}`;
  return url.toString();
}
