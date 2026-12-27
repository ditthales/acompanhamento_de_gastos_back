// Fechar a fatura com a data e o valor reais (BE-197, D-044). O valor real vale nas contas do ciclo pela
// view `statement_totals`; aqui ficam a gravação e as compras que a data real põe em outra fatura.
import type { Tx } from '../../db/tx.js';
import type { IsoDate } from '../../lib/dates.js';
import { ApiError, businessRule, notFound } from '../../lib/errors.js';
import { todayForUser } from '../settlements/repository.js';
import { updateTransaction } from '../transactions/service.js';
import { assertCycleWritable } from './guard.js';
import {
  findStatementNeighbors,
  listMisplacedPurchases,
  lockStatement,
  updateStatementClose,
  type StatementNeighborsRow,
} from './repository.js';
import type { CloseStatementInput, StatementBody, StatementClosePreviewBody } from './schemas.js';
import { statementRows, toStatement, type StatementRow } from './statements.js';

/**
 * A data real tem que ser possível: já passou (no fuso do usuário), é antes do vencimento e depois do
 * fechamento da fatura anterior, real ou previsto.
 */
async function assertClosedOn(
  tx: Tx,
  closedOn: IsoDate,
  dueDate: IsoDate | null,
  neighbors: StatementNeighborsRow,
): Promise<void> {
  const invalid = (issue: string) =>
    new ApiError(400, 'VALIDATION_ERROR', undefined, [{ field: 'closed_on', issue }]);
  if (closedOn > (await todayForUser(tx))) throw invalid('must not be in the future');
  if (dueDate && closedOn >= dueDate) throw invalid('must be before due_date');
  if (neighbors.previous_closing && closedOn <= neighbors.previous_closing) {
    throw invalid('must be after the previous statement closing');
  }
}

/** As compras do lado errado de `closedOn`: as que saem para a próxima fatura e as que vêm dela. */
async function misplacedPurchases(
  tx: Tx,
  workspaceId: string,
  statement: StatementRow,
  closedOn: IsoDate,
  neighbors: StatementNeighborsRow,
): Promise<Pick<StatementClosePreviewBody, 'leaving' | 'entering'>> {
  const canMove = neighbors.next_id !== null && neighbors.next_status !== 'closed';
  const rows = await listMisplacedPurchases(tx, workspaceId, {
    accountId: statement.account_id,
    cycleId: statement.cycle_id,
    nextCycleId: canMove ? neighbors.next_id : null,
    closedOn,
  });
  const side = (leaving: boolean) =>
    rows
      .filter((r) => (r.cycle_id === statement.cycle_id) === leaving)
      .map(({ id, description, occurred_on, amount_cents }) => ({
        id,
        description,
        occurred_on,
        amount_cents,
        can_move: canMove,
      }));
  return { leaving: side(true), entering: side(false) };
}

/** `GET {ws}/statements/{id}/close-preview` (BE-197): o que mudaria ao fechar em `closedOn`. */
export async function previewStatementClose(
  tx: Tx,
  workspaceId: string,
  statementId: string,
  closedOn: IsoDate,
): Promise<StatementClosePreviewBody> {
  const statement = (await statementRows(tx, workspaceId, { statementId }))[0];
  if (!statement) throw notFound();
  const neighbors = await findStatementNeighbors(tx, workspaceId, statementId);
  await assertClosedOn(tx, closedOn, statement.due_date, neighbors);
  const moves = await misplacedPurchases(tx, workspaceId, statement, closedOn, neighbors);
  const sum = (items: StatementClosePreviewBody['leaving']) =>
    items.reduce((total, i) => total + (i.can_move ? i.amount_cents : 0), 0);
  return {
    projected_cents: statement.projected_cents,
    projected_after_move_cents:
      statement.projected_cents - sum(moves.leaving) + sum(moves.entering),
    next_cycle: neighbors.next_id ? { id: neighbors.next_id, label: neighbors.next_label! } : null,
    ...moves,
  };
}

/**
 * `POST {ws}/statements/{id}/close` (BE-197): grava a data e o valor reais, ou corrige os que já havia,
 * e move as compras escolhidas entre esta fatura e a próxima. Não mexe no pagamento. Uma compra que não
 * está na prévia dessa data: `422` (`transaction_not_movable`), e nada é gravado. A linha da fatura fica
 * travada, então de dois pedidos simultâneos vale o segundo, inteiro.
 */
export async function closeStatement(
  tx: Tx,
  workspaceId: string,
  statementId: string,
  input: CloseStatementInput,
): Promise<StatementBody> {
  const found = (await statementRows(tx, workspaceId, { statementId }))[0];
  if (!found) throw notFound();
  await assertCycleWritable(tx, workspaceId, found.cycle_id);
  await lockStatement(tx, workspaceId, statementId);
  const current = (await statementRows(tx, workspaceId, { statementId }))[0]!;
  const neighbors = await findStatementNeighbors(tx, workspaceId, statementId);
  await assertClosedOn(tx, input.closed_on, current.due_date, neighbors);

  const ids = new Set(input.move_transaction_ids);
  if (ids.size > 0) {
    const { leaving, entering } = await misplacedPurchases(
      tx,
      workspaceId,
      current,
      input.closed_on,
      neighbors,
    );
    const target = new Map<string, string>();
    for (const t of leaving) if (t.can_move) target.set(t.id, neighbors.next_id!);
    for (const t of entering) target.set(t.id, current.cycle_id);
    const refused = [...ids].filter((id) => !target.has(id));
    if (refused.length > 0) {
      throw businessRule('transaction_not_movable', { transaction_ids: refused });
    }
    for (const id of ids) {
      await updateTransaction(tx, workspaceId, id, { cycle_id: target.get(id)! });
    }
  }

  await updateStatementClose(tx, workspaceId, statementId, {
    closedOn: input.closed_on,
    amountCents: input.closed_amount_cents,
  });
  return toStatement((await statementRows(tx, workspaceId, { statementId }))[0]!);
}

/**
 * `DELETE {ws}/statements/{id}/close` (BE-197): volta ao projetado e à data prevista. O pagamento e as
 * compras que mudaram de fatura ficam como estão. Já aberta: `200` sem mudança.
 */
export async function reopenStatement(
  tx: Tx,
  workspaceId: string,
  statementId: string,
): Promise<StatementBody> {
  const found = (await statementRows(tx, workspaceId, { statementId }))[0];
  if (!found) throw notFound();
  await assertCycleWritable(tx, workspaceId, found.cycle_id);
  if (found.closed_on) await updateStatementClose(tx, workspaceId, statementId, null);
  return toStatement((await statementRows(tx, workspaceId, { statementId }))[0]!);
}
