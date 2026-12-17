// Só SQL. Funções pequenas, nomeadas pelo que fazem.
// BE-031 criou o mínimo que a criação de cartão precisa (`listWritableCycles`, `insertStatement`);
// o módulo de ciclos (M4, BE-050 em diante) completa o resto.
import type { Tx } from '../../db/tx.js';
import type { IsoDate } from '../../lib/dates.js';

/** O que as regras de fatura precisam de um ciclo. */
export interface CycleDatesRow {
  id: string;
  start_date: IsoDate;
  end_date: IsoDate;
}

/**
 * Ciclos que ainda aceitam escrita (`open` e `planned`), em ordem de data. São os que ganham fatura
 * quando um cartão é criado (BE-031).
 */
export async function listWritableCycles(tx: Tx, workspaceId: string): Promise<CycleDatesRow[]> {
  const { rows } = await tx.query<CycleDatesRow>(
    `SELECT id, start_date, end_date
       FROM cycles
      WHERE workspace_id = $1 AND status IN ('open', 'planned')
      ORDER BY start_date, id`,
    [workspaceId],
  );
  return rows;
}

export interface InsertStatementInput {
  accountId: string;
  cycleId: string;
  closingDate: IsoDate;
  dueDate: IsoDate | null;
}

/**
 * Fatura de um cartão num ciclo. Idempotente: se já existe (`UNIQUE (account_id, cycle_id)`), nada
 * muda. Devolve `true` quando criou a linha.
 */
export async function insertStatement(
  tx: Tx,
  workspaceId: string,
  input: InsertStatementInput,
): Promise<boolean> {
  const { rowCount } = await tx.query(
    `INSERT INTO account_statements (workspace_id, account_id, cycle_id, closing_date, due_date)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (account_id, cycle_id) DO NOTHING`,
    [workspaceId, input.accountId, input.cycleId, input.closingDate, input.dueDate],
  );
  return rowCount === 1;
}
