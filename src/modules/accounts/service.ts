// Regras de negócio. Recebe o `tx` da transação e chama o repositório.
import type { Tx } from '../../db/tx.js';
import { notFound } from '../../lib/errors.js';
import { statementClosingDate, statementDueDate } from '../../lib/dates.js';
import { insertStatement, listWritableCycles } from '../cycles/repository.js';
import {
  findAccount,
  insertAccount,
  listAccounts as listAccountRows,
  type AccountRow,
} from './repository.js';
import type {
  AccountBody,
  AccountListBody,
  CreateAccountInput,
  ListAccountsInput,
} from './schemas.js';

/** Linha do banco → `Account` da API (`archived_at` em ISO 8601). Usado por todas as rotas. */
export function toAccount(row: AccountRow): AccountBody {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    institution: row.institution,
    closing_day: row.closing_day,
    due_day: row.due_day,
    credit_limit_cents: row.credit_limit_cents,
    color: row.color,
    sort_order: row.sort_order,
    archived_at: row.archived_at ? row.archived_at.toISOString() : null,
  };
}

/** `GET {ws}/accounts` (BE-030): contas, cartões e credores, com filtro opcional por tipo. */
export async function listAccounts(
  tx: Tx,
  workspaceId: string,
  query: ListAccountsInput,
): Promise<AccountListBody> {
  const rows = await listAccountRows(tx, workspaceId, query.include_archived, query.kind);
  return { items: rows.map(toAccount) };
}

/**
 * `GET {ws}/accounts/{id}` (BE-032): detalhe de uma conta, arquivada ou não. Inexistente ou de outro
 * workspace → `404 NOT_FOUND`.
 */
export async function getAccount(
  tx: Tx,
  workspaceId: string,
  accountId: string,
): Promise<AccountBody> {
  const row = await findAccount(tx, workspaceId, accountId);
  if (!row) throw notFound();
  return toAccount(row);
}

/**
 * `POST {ws}/accounts` (BE-031): cadastra a conta. Se for cartão, cria a fatura dele em cada ciclo
 * `open` ou `planned` (com `closing_date` e `due_date` de `lib/dates.ts`), para que ele já apareça
 * no checklist do ciclo atual com valor 0. Ciclos `closed` não ganham fatura.
 */
export async function createAccount(
  tx: Tx,
  workspaceId: string,
  input: CreateAccountInput,
): Promise<AccountBody> {
  const row = await insertAccount(tx, workspaceId, input);
  if (row.kind === 'credit_card') {
    for (const cycle of await listWritableCycles(tx, workspaceId)) {
      const closingDate = statementClosingDate(cycle, row);
      await insertStatement(tx, workspaceId, {
        accountId: row.id,
        cycleId: cycle.id,
        closingDate,
        dueDate: statementDueDate(closingDate, row),
      });
    }
  }
  return toAccount(row);
}
