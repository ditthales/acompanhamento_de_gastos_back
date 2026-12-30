// Só SQL. Funções pequenas, nomeadas pelo que fazem.
//
// Só as funções `my_debt*` e `my_prepaid_*` do banco (migrações 045, 051, 053 e 055), que escolhem as colunas permitidas (BE-183). Nenhuma
// consulta direta às tabelas do espaço: a pessoa não é membro dele.
import type { Tx } from '../../db/tx.js';
import type { PageCursor } from '../../lib/cursor.js';
import type { IsoDate } from '../../lib/dates.js';
import type { MovementKind } from '../prepaid/repository.js';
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
  const { rows } = await tx.query<DebtItemBody>('SELECT * FROM my_debt_cycle_items($1, $2)', [
    personId,
    cycleId,
  ]);
  return rows;
}

export interface SharedCardRow {
  id: string;
  name: string;
  color: string | null;
  topup_day: number | null;
  balance_cents: number;
  last_topup_on: IsoDate | null;
  last_checked_on: IsoDate | null;
  show_movements: boolean;
}

/** Os cartões pré-pagos compartilhados com o usuário da transação (BE-205). */
export async function listMyPrepaidCards(tx: Tx, personId: string): Promise<SharedCardRow[]> {
  return (await tx.query<SharedCardRow>('SELECT * FROM my_prepaid_cards($1)', [personId])).rows;
}

export interface SharedMovementRow {
  id: string;
  kind: MovementKind;
  amount_cents: number;
  occurred_on: IsoDate;
  description: string | null;
  /** `created_at` com microssegundos, para o cursor. */
  created_at_text: string;
}

/** Até `limit` movimentos de um cartão que o dono mostra por inteiro, depois do `cursor`. */
export async function listMyPrepaidMovements(
  tx: Tx,
  personId: string,
  cardId: string,
  limit: number,
  cursor?: PageCursor,
): Promise<SharedMovementRow[]> {
  const { rows } = await tx.query<SharedMovementRow>(
    `SELECT id, kind, amount_cents, occurred_on, description,
            to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at_text
       FROM my_prepaid_movements($1, $2, $3, $4, $5, $6)`,
    [personId, cardId, limit, cursor?.o ?? null, cursor?.c ?? null, cursor?.i ?? null],
  );
  return rows;
}
