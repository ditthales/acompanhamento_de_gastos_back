// Faturas de cartão do ciclo (BE-061): consulta reaproveitada por BE-062/BE-063, que devolvem uma
// fatura no mesmo formato.
import type { Tx } from '../../db/tx.js';
import type { IsoDate } from '../../lib/dates.js';
import { notFound } from '../../lib/errors.js';
import { assertCycleWritable } from './guard.js';
import { findCycleWithNeighbors } from './repository.js';
import type {
  SettleStatementInput,
  StatementBody,
  StatementListBody,
  StatementStatusValue,
} from './schemas.js';

export interface StatementRow {
  id: string;
  cycle_id: string;
  account_id: string;
  account_name: string;
  closing_date: IsoDate | null;
  due_date: IsoDate | null;
  settled_at: Date | null;
  settled_amount_cents: number | null;
  amount_cents: number;
  pending_cents: number;
  status: StatementStatusValue;
  carried_in_cents: number;
  carried_out_cents: number;
  transactions_count: number;
}

/**
 * Faturas com valor, o que falta e situação (`statement_totals`) e quantidade de lançamentos.
 * Filtra por ciclo e/ou por fatura. Ordem: `sort_order` da conta, nome.
 */
export async function statementRows(
  tx: Tx,
  workspaceId: string,
  filter: { cycleId?: string; statementId?: string },
): Promise<StatementRow[]> {
  const { rows } = await tx.query<StatementRow>(
    `SELECT s.id, s.cycle_id, s.account_id, s.label AS account_name, s.closing_date, s.due_date,
            s.settled_at, s.settled_amount_cents, s.amount_cents, s.pending_cents, s.status,
            s.carried_in_cents, s.carried_out_cents,
            (SELECT count(*) FROM transactions t
              WHERE t.account_id = s.account_id AND t.cycle_id = s.cycle_id
                AND t.deleted_at IS NULL AND t.type = 'expense')::int AS transactions_count
       FROM statement_totals s
       JOIN accounts a ON a.id = s.account_id
      WHERE s.workspace_id = $1
        AND ($2::uuid IS NULL OR s.cycle_id = $2)
        AND ($3::uuid IS NULL OR s.id = $3)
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
    pending_cents: row.pending_cents,
    status: row.status,
    carried_in_cents: row.carried_in_cents,
    carried_out_cents: row.carried_out_cents,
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

/**
 * `POST {ws}/statements/{id}/settle` (BE-062, BE-116): registra o pagamento da fatura (o `pg` do
 * cartão). `settled_amount_cents` é o **total** pago: substitui o que havia, não soma. Sem ele, o
 * valor atual da fatura, o que também completa uma fatura paga em parte. Sem `settled_at`, agora.
 * Já quitada: devolve como está. A linha fica travada, então de dois pedidos simultâneos o segundo
 * vê o resultado do primeiro. Ciclo fechado: `409 CYCLE_CLOSED`. Não existe no workspace: `404`.
 */
export async function settleStatement(
  tx: Tx,
  workspaceId: string,
  statementId: string,
  input: SettleStatementInput,
): Promise<StatementBody> {
  const found = (await statementRows(tx, workspaceId, { statementId }))[0];
  if (!found) throw notFound();
  await assertCycleWritable(tx, workspaceId, found.cycle_id);
  await tx.query(
    'SELECT 1 FROM account_statements WHERE workspace_id = $1 AND id = $2 FOR UPDATE',
    [workspaceId, statementId],
  );
  const current = (await statementRows(tx, workspaceId, { statementId }))[0]!;
  if (current.status === 'paid') return toStatement(current);
  await tx.query(
    `UPDATE account_statements SET settled_at = $1, settled_amount_cents = $2
      WHERE workspace_id = $3 AND id = $4`,
    [
      input?.settled_at ?? new Date(),
      input?.settled_amount_cents ?? current.amount_cents,
      workspaceId,
      statementId,
    ],
  );
  return toStatement((await statementRows(tx, workspaceId, { statementId }))[0]!);
}

/**
 * `DELETE {ws}/statements/{id}/settle` (BE-063): desfaz o `pg` da fatura (marcou errado):
 * `settled_at` e `settled_amount_cents` voltam a `null`. Já não paga: `200` sem mudança. Ciclo
 * fechado: `409 CYCLE_CLOSED`. Não existe no workspace: `404`.
 */
export async function unsettleStatement(
  tx: Tx,
  workspaceId: string,
  statementId: string,
): Promise<StatementBody> {
  const current = (await statementRows(tx, workspaceId, { statementId }))[0];
  if (!current) throw notFound();
  await assertCycleWritable(tx, workspaceId, current.cycle_id);
  if (!current.settled_at) return toStatement(current);
  await tx.query(
    `UPDATE account_statements SET settled_at = NULL, settled_amount_cents = NULL
      WHERE workspace_id = $1 AND id = $2`,
    [workspaceId, statementId],
  );
  return toStatement((await statementRows(tx, workspaceId, { statementId }))[0]!);
}
