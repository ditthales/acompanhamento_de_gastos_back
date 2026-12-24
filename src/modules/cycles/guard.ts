// Guarda de ciclo fechado (BE-064), na aplicação. O banco tem a mesma regra num gatilho
// (migração 007), como defesa extra para caminhos que esqueçam de chamar esta função.
import type { Tx } from '../../db/tx.js';
import { ApiError } from '../../lib/errors.js';

/**
 * Garante que o ciclo aceita escrita. Chamar em todo serviço que escreve em `transactions`,
 * `transaction_shares`, `account_statements`, `settlements`, `person_cycle_agreements`,
 * `budgets`, `budget_closures` ou `goal_movements`; ao mover um lançamento, para o ciclo de origem e o de destino.
 *
 * - Ciclo `closed`: `409 CYCLE_CLOSED`.
 * - Ciclo que não existe no workspace: `422 INVALID_REFERENCE` (`cycle_id`, `not_found`).
 *
 * Trava o ciclo com `FOR SHARE` até o fim da transação: um `close` concorrente (que usa
 * `FOR UPDATE`, BE-056) espera esta escrita terminar, e vice-versa.
 */
export async function assertCycleWritable(
  tx: Tx,
  workspaceId: string,
  cycleId: string,
): Promise<void> {
  const { rows } = await tx.query<{ status: string }>(
    `SELECT status::text FROM cycles WHERE workspace_id = $1 AND id = $2 FOR SHARE`,
    [workspaceId, cycleId],
  );
  if (!rows[0]) {
    throw new ApiError(422, 'INVALID_REFERENCE', undefined, [
      { field: 'cycle_id', issue: 'not_found' },
    ]);
  }
  if (rows[0].status === 'closed') throw new ApiError(409, 'CYCLE_CLOSED');
}
