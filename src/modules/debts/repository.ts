// Só SQL. Funções pequenas, nomeadas pelo que fazem.
//
// Só as funções `my_debt*` do banco (migrações 045 e 051), que escolhem as colunas permitidas (BE-183). Nenhuma
// consulta direta às tabelas do espaço: a pessoa não é membro dele.
import type { Tx } from '../../db/tx.js';
import type { IsoDate } from '../../lib/dates.js';
import type { DebtCycleBody, DebtItemBody } from './schemas.js';

export interface DebtRow {
  person_id: string;
  owner_name: string;
  workspace_name: string;
  total_balance_cents: number;
  current_cycle_id: string | null;
  current_cycle_label: string | null;
  current_balance_cents: number | null;
  current_pending_cents: number | null;
}

/** Os cadastros ligados ao usuário da transação. */
export async function listMyDebts(tx: Tx): Promise<DebtRow[]> {
  return (await tx.query<DebtRow>('SELECT * FROM my_debts()')).rows;
}

export async function listMyDebtCycles(tx: Tx, personId: string): Promise<DebtCycleBody[]> {
  const { rows } = await tx.query<DebtCycleBody & { reference_month: IsoDate }>(
    'SELECT * FROM my_debt_cycle_balances($1)',
    [personId],
  );
  return rows;
}

export async function listMyDebtItems(
  tx: Tx,
  personId: string,
  cycleId: string,
): Promise<DebtItemBody[]> {
  const { rows } = await tx.query<DebtItemBody>('SELECT * FROM my_debt_items($1, $2)', [
    personId,
    cycleId,
  ]);
  return rows;
}
