// Regras de negócio. Recebe o `tx` da transação e chama o repositório.
import type { Tx } from '../../db/tx.js';
import { listAccounts as listAccountRows, type AccountRow } from './repository.js';
import type { AccountBody, AccountListBody, ListAccountsInput } from './schemas.js';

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
