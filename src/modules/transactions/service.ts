// Regras de negócio. Recebe o `tx` da transação e chama o repositório.
import type { Tx } from '../../db/tx.js';
import { statementClosingDate, statementDueDate } from '../../lib/dates.js';
import { ApiError, businessRule, notFound } from '../../lib/errors.js';
import { isValidDate } from '../../lib/schemas.js';
import { replaceShares } from '../split-rules/shares.js';
import { assertCycleWritable } from '../cycles/guard.js';
import { findCycleWithNeighbors, insertStatement } from '../cycles/repository.js';
import { suggestCycle } from '../cycles/service.js';
import { findInstallmentPlanSummary } from '../installments/repository.js';
import { loadTransactions } from './load.js';
import { validateManualShares, validateRefs } from './refs.js';
import {
  findTransactionRow,
  insertTransaction,
  listTransactionRows,
  transactionTotals,
  type TransactionCursor,
  type TransactionFilters,
  type TransactionRow,
} from './repository.js';
import type {
  CreateTransactionInput,
  ListTransactionsInput,
  TransactionBody,
  TransactionDetailBody,
  TransactionListBody,
} from './schemas.js';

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

/** O lançamento no formato da API, com as partes. */
export async function loadTransaction(
  tx: Tx,
  workspaceId: string,
  transactionId: string,
): Promise<TransactionBody | undefined> {
  const row = await findTransactionRow(tx, workspaceId, transactionId);
  return row ? (await loadTransactions(tx, [row]))[0] : undefined;
}

/**
 * `GET {ws}/transactions/{id}` (BE-072): o lançamento (excluído ou de outro workspace → `404`);
 * se for parcela, com o resumo do plano.
 */
export async function getTransaction(
  tx: Tx,
  workspaceId: string,
  transactionId: string,
): Promise<TransactionDetailBody> {
  const transaction = await loadTransaction(tx, workspaceId, transactionId);
  if (!transaction) throw notFound();
  if (!transaction.installment_plan_id) return transaction;
  const plan = await findInstallmentPlanSummary(tx, workspaceId, transaction.installment_plan_id);
  return plan ? { ...transaction, installment_plan: plan } : transaction;
}

/**
 * Ciclo do lançamento: o informado, ou a sugestão de BE-051 pela data e conta. Sem ciclo para a
 * data: `422 BUSINESS_RULE` (`no_cycle_for_date`, com o `reference_month` sugerido).
 */
async function resolveCycle(
  tx: Tx,
  workspaceId: string,
  input: Pick<CreateTransactionInput, 'cycle_id' | 'occurred_on' | 'account_id'>,
): Promise<string> {
  if (input.cycle_id) return input.cycle_id;
  const suggestion = await suggestCycle(
    tx,
    workspaceId,
    input.occurred_on,
    input.account_id ?? undefined,
  );
  if (!suggestion.cycle) {
    throw businessRule('no_cycle_for_date', {
      field: 'occurred_on',
      reference_month: suggestion.reference_month,
    });
  }
  return suggestion.cycle.id;
}

/**
 * `POST {ws}/transactions` (BE-071): lança uma despesa, receita ou estorno, numa transação:
 *
 * 1. ciclo (informado ou sugerido) e a guarda de ciclo fechado (`409 CYCLE_CLOSED`);
 * 2. referências (`validateRefs`);
 * 3. divisão: `split_rule_id` e `shares` juntos → `split_and_shares`; receita dividida →
 *    `income_cannot_be_split`; partes manuais (`validateManualShares`);
 * 4. pagamento: no cartão, `settled_at` sempre nulo (`settled: true` →
 *    `settle_statement_instead`); fora dele, `settled` informado é respeitado, e sem ele nasce
 *    pago se não tem `due_date`;
 * 5. grava o lançamento e as partes (`replaceShares`, BE-045);
 * 6. cartão sem fatura no ciclo (arquivado e desarquivado, por exemplo) ganha a fatura, para o
 *    lançamento aparecer no checklist.
 */
export async function createTransaction(
  tx: Tx,
  workspaceId: string,
  input: CreateTransactionInput,
): Promise<TransactionBody> {
  const cycleId = await resolveCycle(tx, workspaceId, input);
  await assertCycleWritable(tx, workspaceId, cycleId);

  const account = await validateRefs(tx, workspaceId, {
    type: input.type,
    account_id: input.account_id ?? null,
    category_id: input.category_id ?? null,
    counterparty_person_id: input.counterparty_person_id ?? null,
    split_rule_id: input.split_rule_id ?? null,
  });

  if (input.split_rule_id && input.shares) {
    throw businessRule('split_and_shares', { field: 'shares' });
  }
  if (input.type === 'income' && (input.split_rule_id || input.shares?.length)) {
    throw businessRule('income_cannot_be_split', {
      field: input.split_rule_id ? 'split_rule_id' : 'shares',
    });
  }
  if (input.shares?.length) {
    await validateManualShares(tx, workspaceId, input.amount_cents, input.shares);
  }

  let settledAt: Date | null;
  if (account?.kind === 'credit_card') {
    if (input.settled === true)
      throw businessRule('settle_statement_instead', { field: 'settled' });
    settledAt = null;
  } else if (input.settled !== undefined) {
    settledAt = input.settled ? new Date() : null;
  } else {
    settledAt = input.due_date ? null : new Date();
  }

  const id = await insertTransaction(tx, workspaceId, {
    id: input.id,
    cycle_id: cycleId,
    type: input.type,
    account_id: input.account_id ?? null,
    category_id: input.category_id ?? null,
    description: input.description,
    amount_cents: input.amount_cents,
    occurred_on: input.occurred_on,
    due_date: input.due_date ?? null,
    settled_at: settledAt,
    counterparty_person_id: input.counterparty_person_id ?? null,
    split_rule_id: input.split_rule_id ?? null,
    notes: input.notes ?? null,
  });
  await replaceShares(
    tx,
    workspaceId,
    id,
    input.amount_cents,
    input.split_rule_id ?? null,
    input.shares?.map((s) => ({ personId: s.person_id, amountCents: s.amount_cents })),
  );

  if (account?.kind === 'credit_card') {
    const cycle = (await findCycleWithNeighbors(tx, workspaceId, cycleId))!;
    const closingDate = statementClosingDate(cycle, account);
    await insertStatement(tx, workspaceId, {
      accountId: account.id,
      cycleId,
      closingDate,
      dueDate: statementDueDate(closingDate, account),
    });
  }

  return (await loadTransaction(tx, workspaceId, id))!;
}
