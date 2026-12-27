// Faturas de cartão do ciclo (BE-061): consulta reaproveitada por BE-062/BE-063, que devolvem uma
// fatura no mesmo formato.
import type { Tx } from '../../db/tx.js';
import { statementDates, type IsoDate } from '../../lib/dates.js';
import { ApiError, businessRule, notFound } from '../../lib/errors.js';
import { assertCycleWritable } from './guard.js';
import { findCycleWithNeighbors, lockStatement, updateStatementDates } from './repository.js';
import type {
  SettleStatementInput,
  StatementBody,
  StatementListBody,
  StatementStatusValue,
  UpdateStatementInput,
} from './schemas.js';

export interface StatementRow {
  id: string;
  cycle_id: string;
  account_id: string;
  account_name: string;
  closing_date: IsoDate | null;
  due_date: IsoDate | null;
  custom_dates: boolean;
  settled_at: Date | null;
  settled_amount_cents: number | null;
  amount_cents: number;
  pending_cents: number;
  status: StatementStatusValue;
  carried_in_cents: number;
  carried_out_cents: number;
  transactions_count: number;
  /** Fechamento real (BE-197); `null` = ainda é a projeção. */
  closed_on: IsoDate | null;
  projected_cents: number;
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
            d.custom_dates, s.settled_at, s.settled_amount_cents, s.amount_cents, s.pending_cents, s.status,
            s.carried_in_cents, s.carried_out_cents, s.closed_on, s.projected_cents,
            (SELECT count(*) FROM transactions t
              WHERE t.account_id = s.account_id AND t.cycle_id = s.cycle_id
                AND t.deleted_at IS NULL AND t.type = 'expense')::int AS transactions_count
       FROM statement_totals s
       JOIN accounts a ON a.id = s.account_id
       JOIN account_statements d ON d.id = s.id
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
    custom_dates: row.custom_dates,
    amount_cents: row.amount_cents,
    transactions_count: row.transactions_count,
    settled_at: row.settled_at ? row.settled_at.toISOString() : null,
    settled_amount_cents: row.settled_amount_cents,
    pending_cents: row.pending_cents,
    status: row.status,
    carried_in_cents: row.carried_in_cents,
    carried_out_cents: row.carried_out_cents,
    closed_on: row.closed_on,
    projected_cents: row.projected_cents,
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
  await lockStatement(tx, workspaceId, statementId);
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

/** O vencimento de uma fatura fechada continua depois do fechamento real (BE-197). */
function assertDueAfterClosed(dueDate: IsoDate | null, closedOn: IsoDate | null): void {
  if (dueDate && closedOn && dueDate <= closedOn) {
    throw new ApiError(400, 'VALIDATION_ERROR', undefined, [
      { field: 'due_date', issue: 'must be after closed_on' },
    ]);
  }
}

/** Os dias do cartão e o período do ciclo da fatura, para refazer as datas. */
async function calculatedDates(tx: Tx, workspaceId: string, statementId: string) {
  const { rows } = await tx.query<{
    closing_day: number | null;
    due_day: number | null;
    start_date: IsoDate;
    end_date: IsoDate;
  }>(
    `SELECT a.closing_day, a.due_day, c.start_date, c.end_date
       FROM account_statements s
       JOIN accounts a ON a.workspace_id = s.workspace_id AND a.id = s.account_id
       JOIN cycles c ON c.workspace_id = s.workspace_id AND c.id = s.cycle_id
      WHERE s.workspace_id = $1 AND s.id = $2`,
    [workspaceId, statementId],
  );
  return statementDates(rows[0]!, rows[0]!);
}

/**
 * `PATCH {ws}/statements/{id}` (BE-157): ajusta o fechamento e o vencimento da fatura só neste
 * ciclo. Mandar uma data liga `custom_dates`, e nenhum recálculo mexe mais nela; `custom_dates:
 * false` volta às datas calculadas. Sem campos, devolve como está. O vencimento pode passar do fim
 * do ciclo (feriado no último dia), mas não vir antes do fechamento nem no mesmo dia: `400`. Fatura
 * fechada (BE-197) tem o fechamento real: mandar `closing_date` dá `422 statement_closed`. Ciclo
 * fechado: `409 CYCLE_CLOSED`. Não existe no workspace: `404`.
 */
export async function updateStatement(
  tx: Tx,
  workspaceId: string,
  statementId: string,
  input: UpdateStatementInput,
): Promise<StatementBody> {
  const found = (await statementRows(tx, workspaceId, { statementId }))[0];
  if (!found) throw notFound();
  await assertCycleWritable(tx, workspaceId, found.cycle_id);
  await lockStatement(tx, workspaceId, statementId);
  const current = (await statementRows(tx, workspaceId, { statementId }))[0]!;

  if (current.closed_on && input.closing_date !== undefined) throw businessRule('statement_closed');
  if (input.custom_dates === false) {
    const dates = await calculatedDates(tx, workspaceId, statementId);
    assertDueAfterClosed(dates.dueDate, current.closed_on);
    await updateStatementDates(tx, workspaceId, statementId, dates, false);
  } else if (input.closing_date !== undefined || input.due_date !== undefined) {
    const dates = {
      closingDate: input.closing_date ?? current.closing_date,
      dueDate: input.due_date ?? current.due_date,
    };
    if (dates.closingDate && dates.dueDate && dates.dueDate <= dates.closingDate) {
      throw new ApiError(400, 'VALIDATION_ERROR', undefined, [
        { field: 'due_date', issue: 'must be after closing_date' },
      ]);
    }
    assertDueAfterClosed(dates.dueDate, current.closed_on);
    await updateStatementDates(tx, workspaceId, statementId, dates, true);
  }
  return toStatement((await statementRows(tx, workspaceId, { statementId }))[0]!);
}
