// Regras de negócio. Recebe o `tx` da transação e chama o repositório.
import type { Tx } from '../../db/tx.js';
import { addMonths, statementClosingDate, type IsoDate } from '../../lib/dates.js';
import { ApiError, notFound } from '../../lib/errors.js';
import { findAccount } from '../accounts/repository.js';
import {
  findCycleByReferenceMonth,
  findCycleContaining,
  findCycleWithNeighbors,
  findStatementClosingDate,
  listCycles as listCycleRows,
  type CycleRow,
} from './repository.js';
import type {
  CycleBody,
  CycleDetailBody,
  CycleListBody,
  CycleSuggestionBody,
  CycleSummaryBody,
  ListCyclesInput,
} from './schemas.js';

/** Linha de `cycles` → objeto Ciclo da API (datas `date` já chegam como string). */
export function toCycle(row: CycleRow): CycleBody {
  return {
    id: row.id,
    label: row.label,
    reference_month: row.reference_month,
    start_date: row.start_date,
    end_date: row.end_date,
    status: row.status,
    notes: row.notes,
    created_at: row.created_at.toISOString(),
    closed_at: row.closed_at ? row.closed_at.toISOString() : null,
  };
}

/** `GET {ws}/cycles/{id}` (BE-053): o ciclo e os vizinhos. Não existe no workspace: `404`. */
export async function getCycle(
  tx: Tx,
  workspaceId: string,
  cycleId: string,
): Promise<CycleDetailBody> {
  const row = await findCycleWithNeighbors(tx, workspaceId, cycleId);
  if (!row) throw notFound();
  return { ...toCycle(row), previous_id: row.previous_id, next_id: row.next_id };
}

/** `GET {ws}/cycles` (BE-050): mais novo primeiro, com filtros de estado e de mês. */
export async function listCycles(
  tx: Tx,
  workspaceId: string,
  query: ListCyclesInput,
): Promise<CycleListBody> {
  const rows = await listCycleRows(tx, workspaceId, query);
  return { items: rows.map(toCycle) };
}

function toCycleSummary(row: CycleRow): CycleSummaryBody {
  return {
    id: row.id,
    label: row.label,
    reference_month: row.reference_month,
    status: row.status,
  };
}

/** Dia 1 do mês da data: `2027-03-15` → `2027-03-01`. */
const firstOfMonth = (date: IsoDate): IsoDate => `${date.slice(0, 8)}01`;

/**
 * `GET {ws}/cycles/suggest` (BE-051): em qual ciclo cai um lançamento com essa data e conta.
 * Exportado para BE-071 usar quando o lançamento chega sem `cycle_id`.
 *
 * 1. Ciclo base = o que contém `date`. Sem ele: `cycle: null`, `no_cycle_for_date`, com o dia 1 do
 *    mês da data como palpite de `reference_month`.
 * 2. Cartão de crédito com `date` depois do fechamento da fatura no ciclo base: ciclo seguinte
 *    (`reference_month + 1 mês`), que pode não existir (`cycle: null`). O fechamento vem da fatura
 *    gravada; sem fatura (conta criada depois do ciclo), é calculado por `statementClosingDate`.
 * 3. Senão, o ciclo base. Contas que não são cartão ignoram o fechamento.
 *
 * Conta inexistente no workspace (ou escondida pelo RLS): `422 INVALID_REFERENCE`.
 */
export async function suggestCycle(
  tx: Tx,
  workspaceId: string,
  date: IsoDate,
  accountId?: string,
): Promise<CycleSuggestionBody> {
  const account = accountId ? await findAccount(tx, workspaceId, accountId) : undefined;
  if (accountId && !account) {
    throw new ApiError(422, 'INVALID_REFERENCE', undefined, [
      { field: 'account_id', issue: 'not_found' },
    ]);
  }

  const base = await findCycleContaining(tx, workspaceId, date);
  if (!base)
    return { cycle: null, reference_month: firstOfMonth(date), reason: 'no_cycle_for_date' };

  if (account?.kind === 'credit_card') {
    const closing =
      (await findStatementClosingDate(tx, workspaceId, account.id, base.id)) ??
      statementClosingDate(base, account);
    if (date > closing) {
      const ref = addMonths(base.reference_month, 1);
      const next = await findCycleByReferenceMonth(tx, workspaceId, ref);
      return {
        cycle: next ? toCycleSummary(next) : null,
        reference_month: ref,
        reason: 'after_card_closing',
      };
    }
  }

  return {
    cycle: toCycleSummary(base),
    reference_month: base.reference_month,
    reason: 'date_in_cycle',
  };
}
