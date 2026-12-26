import type { PoolClient } from 'pg';
import { ApiError } from '../lib/errors.js';
import { translatePgError } from './errors.js';
import { getPool } from './pool.js';

/**
 * O que os repositórios recebem: só `query`. Sem `release()` nem controle de transação,
 * que ficam por conta de `withUserTx` / `withAnonTx`.
 */
export type Tx = Pick<PoolClient, 'query'>;

/** Tempo máximo de cada consulta dentro das transações da API. */
export const STATEMENT_TIMEOUT = '5s';
/** O mesmo, nas transações `snapshot`, que leem o espaço inteiro. */
const SNAPSHOT_STATEMENT_TIMEOUT = '30s';

export interface TxOptions {
  /** Só leitura, e tudo o que ela lê é do mesmo instante, mesmo que o banco mude no meio (BE-149). */
  snapshot?: boolean;
  /** Só leitura: qualquer gravação falha no banco, mesmo por engano do código (BE-163). */
  readOnly?: boolean;
  /** De onde vem a escrita, para o histórico de alterações (BE-170). Sem ele, `app` sem requisição. */
  origin?: WriteOrigin;
}

/** O que o gatilho do histórico (migração 040) grava junto de cada alteração. */
export interface WriteOrigin {
  /** Id da requisição: junta tudo o que ela mudou. */
  requestId?: string;
  /** Credencial do agente que está chamando; sem ela, a origem é o app. */
  grantId?: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Abre uma transação, prepara a sessão com `setup` e entrega a conexão para `fn`.
 * COMMIT se `fn` resolver; ROLLBACK e erro traduzido se lançar.
 */
async function runTx<T>(
  setup: (client: PoolClient) => Promise<void>,
  fn: (tx: Tx) => Promise<T>,
  { snapshot = false, readOnly = false }: TxOptions = {},
) {
  const begin = snapshot
    ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'
    : readOnly
      ? 'BEGIN READ ONLY'
      : 'BEGIN';
  const client = await getPool().connect();
  let broken = false;
  try {
    await client.query(begin);
    await setup(client);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (e) {
    // Se nem o ROLLBACK passar, a conexão está em estado desconhecido: descarta do pool.
    await client.query('ROLLBACK').catch(() => {
      broken = true;
    });
    throw translatePgError(e);
  } finally {
    client.release(broken);
  }
}

/**
 * Único caminho para consultar o banco em nome de um usuário. Roda `fn` numa transação com
 * `app.user_id = userId` (o RLS depende dele) e `statement_timeout = 5s`, ambos com
 * `set_config(..., true)` (= `SET LOCAL`): valem só nesta transação e não vazam para a próxima
 * requisição que pegar a mesma conexão.
 *
 * Na mesma ida ao banco confere se o usuário existe e não foi excluído; se não, `401
 * UNAUTHENTICATED` (BE-006: "token de usuário excluído é recusado na primeira consulta").
 */
export async function withUserTx<T>(
  userId: string,
  fn: (tx: Tx) => Promise<T>,
  options: TxOptions = {},
): Promise<T> {
  if (!UUID.test(userId)) throw new ApiError(401, 'UNAUTHENTICATED');
  const { origin = {} } = options;
  return runTx(
    async (client) => {
      const { rows } = await client.query<{ active: boolean }>(
        `SELECT set_config('app.user_id', $1::text, true),
              set_config('statement_timeout', $2::text, true),
              set_config('app.source', $3::text, true),
              set_config('app.grant_id', $4::text, true),
              set_config('app.request_id', $5::text, true),
              EXISTS (SELECT 1 FROM users WHERE id = $1::text::uuid AND deleted_at IS NULL) AS active`,
        [
          userId,
          options.snapshot ? SNAPSHOT_STATEMENT_TIMEOUT : STATEMENT_TIMEOUT,
          origin.grantId ? 'agent' : 'app',
          origin.grantId ?? '',
          origin.requestId ?? '',
        ],
      );
      if (!rows[0]?.active) throw new ApiError(401, 'UNAUTHENTICATED');
    },
    fn,
    options,
  );
}

/**
 * Transação sem usuário, para as rotas de autenticação (BE-011 a BE-014), que só tocam tabelas
 * sem RLS (`users`, `auth_credentials`, `refresh_tokens`) e `bootstrap_user()`. Só pode ser
 * importada em `src/db/**` e `src/modules/auth/**` (regra de lint). Nas tabelas com RLS, não
 * enxerga nada.
 */
export async function withAnonTx<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
  return runTx(async (client) => {
    // app.user_id vazio de propósito: mesmo que alguém tenha usado SET sem LOCAL na conexão,
    // esta transação não herda usuário nenhum.
    await client.query(
      `SELECT set_config('app.user_id', '', true), set_config('statement_timeout', $1::text, true)`,
      [STATEMENT_TIMEOUT],
    );
  }, fn);
}
