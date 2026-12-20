// Regras de negócio. Recebe o `tx` da transação e chama o repositório.
import type { Tx } from '../../db/tx.js';
import { ApiError } from '../../lib/errors.js';
import { isValidDate } from '../../lib/schemas.js';
import { loadTransactions } from './load.js';
import {
  listTransactionRows,
  transactionTotals,
  type TransactionCursor,
  type TransactionFilters,
  type TransactionRow,
} from './repository.js';
import type { ListTransactionsInput, TransactionListBody } from './schemas.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

/** Cursor = `base64url(JSON.stringify({ o, c, i }))` da última linha da página. */
export function encodeCursor(row: Pick<TransactionRow, 'occurred_on' | 'created_at_text' | 'id'>) {
  const c: TransactionCursor = { o: row.occurred_on, c: row.created_at_text, i: row.id };
  return Buffer.from(JSON.stringify(c)).toString('base64url');
}

/** Lê o cursor; malformado dá `400 VALIDATION_ERROR` (`field: 'cursor'`). */
export function decodeCursor(cursor: string): TransactionCursor {
  try {
    const c = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Record<
      string,
      unknown
    >;
    if (
      typeof c.o === 'string' &&
      isValidDate(c.o) &&
      typeof c.c === 'string' &&
      TIMESTAMP.test(c.c) &&
      typeof c.i === 'string' &&
      UUID.test(c.i)
    ) {
      return { o: c.o, c: c.c, i: c.i };
    }
  } catch {
    // cai no erro abaixo
  }
  throw new ApiError(400, 'VALIDATION_ERROR', undefined, [
    { field: 'cursor', issue: 'invalid cursor' },
  ]);
}

/** Separa o `none` dos ids num filtro de vários valores. */
function idsAndNone(values: string[] | undefined) {
  if (!values) return { ids: undefined, none: false };
  return { ids: values.filter((v) => v !== 'none'), none: values.includes('none') };
}

/**
 * `GET {ws}/transactions` (BE-070): uma página de lançamentos com os filtros, em
 * `(occurred_on, created_at, id) DESC`, e os totais do filtro inteiro (geral e por conta).
 */
export async function listTransactions(
  tx: Tx,
  workspaceId: string,
  query: ListTransactionsInput,
): Promise<TransactionListBody> {
  const cursor = query.cursor === undefined ? undefined : decodeCursor(query.cursor);
  const accounts = idsAndNone(query.account_id);
  const categories = idsAndNone(query.category_id);
  const filters: TransactionFilters = {
    cycleId: query.cycle_id,
    accountIds: accounts.ids,
    accountNone: accounts.none,
    categoryIds: categories.ids,
    categoryNone: categories.none,
    type: query.type,
    personId: query.person_id,
    installments: query.installments,
    pendingOnly: query.pending_only,
    q: query.q,
    from: query.from,
    to: query.to,
  };

  const rows = await listTransactionRows(tx, workspaceId, filters, query.limit, cursor);
  const page = rows.slice(0, query.limit);
  const { total, byAccount } = await transactionTotals(tx, workspaceId, filters);
  return {
    items: await loadTransactions(tx, page),
    next_cursor: rows.length > query.limit ? encodeCursor(page[page.length - 1]!) : null,
    totals: {
      count: total.count,
      amount_cents: total.amount_cents,
      my_amount_cents: total.my_amount_cents,
      by_account: byAccount,
    },
  };
}
