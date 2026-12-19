// Faturas de cartão do ciclo (BE-061): consulta reaproveitada por BE-062/BE-063, que devolvem uma
// fatura no mesmo formato.
import type { Tx } from '../../db/tx.js';
import type { IsoDate } from '../../lib/dates.js';
import { notFound } from '../../lib/errors.js';
import { findCycleWithNeighbors } from './repository.js';
import type { StatementBody, StatementListBody } from './schemas.js';

export interface StatementRow {
  id: string;
  account_id: string;
  account_name: string;
  closing_date: IsoDate | null;
  due_date: IsoDate | null;
  settled_at: Date | null;
  settled_amount_cents: number | null;
  amount_cents: number;
  transactions_count: number;
}

/**
 * Faturas com valor (soma das despesas não excluídas do cartão no ciclo, estornos inclusive) e
 * quantidade de lançamentos. Filtra por ciclo e/ou por fatura. Ordem: `sort_order` da conta, nome.
 */
export async function statementRows(
  tx: Tx,
  workspaceId: string,
  filter: { cycleId?: string; statementId?: string },
): Promise<StatementRow[]> {
  const { rows } = await tx.query<StatementRow>(
    `SELECT s.id, s.account_id, a.name AS account_name, s.closing_date, s.due_date,
            s.settled_at, s.settled_amount_cents::int8 AS settled_amount_cents,
            COALESCE(SUM(t.amount_cents), 0)::int8 AS amount_cents,
            count(t.id)::int AS transactions_count
       FROM account_statements s
       JOIN accounts a ON a.id = s.account_id
       LEFT JOIN transactions t ON t.account_id = s.account_id AND t.cycle_id = s.cycle_id
                               AND t.deleted_at IS NULL AND t.type = 'expense'
      WHERE s.workspace_id = $1
        AND ($2::uuid IS NULL OR s.cycle_id = $2)
        AND ($3::uuid IS NULL OR s.id = $3)
      GROUP BY s.id, a.name, a.sort_order
      ORDER BY a.sort_order, a.name, s.id`,
    [workspaceId, filter.cycleId ?? null, filter.statementId ?? null],
  );
  return rows;
}

export function toStatement(row: StatementRow): StatementBody {
  return {
    id: row.id,
    account_id: row.account_id,
    account_name: row.account_name,
    closing_date: row.closing_date,
    due_date: row.due_date,
    amount_cents: row.amount_cents,
    transactions_count: row.transactions_count,
    settled_at: row.settled_at ? row.settled_at.toISOString() : null,
    settled_amount_cents: row.settled_amount_cents,
  };
}

/** `GET {ws}/cycles/{id}/statements` (BE-061). Ciclo que não existe no workspace: `404`. */
export async function listCycleStatements(
  tx: Tx,
  workspaceId: string,
  cycleId: string,
): Promise<StatementListBody> {
  if (!(await findCycleWithNeighbors(tx, workspaceId, cycleId))) throw notFound();
  const rows = await statementRows(tx, workspaceId, { cycleId });
  return { items: rows.map(toStatement) };
}
