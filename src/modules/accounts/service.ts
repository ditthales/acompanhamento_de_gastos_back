// Regras de negócio. Recebe o `tx` da transação e chama o repositório.
import type { Tx } from '../../db/tx.js';
import { ApiError, businessRule, notFound } from '../../lib/errors.js';
import { statementDates } from '../../lib/dates.js';
import {
  currentReferenceMonth,
  deleteEmptyPlannedStatements,
  deleteWritableStatements,
  hasClosedStatements,
  insertStatement,
  listRecalculableStatements,
  listWritableCycles,
  updateStatementDates,
} from '../cycles/repository.js';
import {
  activeInstallmentPlanIds,
  activeRecurringTemplateIds,
  archiveAccount as archiveAccountRow,
  findAccount,
  hasTransactions,
  insertAccount,
  listAccounts as listAccountRows,
  recurringIncomeTemplateIds,
  updateAccount as updateAccountRow,
  type AccountRow,
} from './repository.js';
import type {
  AccountBody,
  AccountListBody,
  CreateAccountInput,
  ListAccountsInput,
  UpdateAccountInput,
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
  if (row.kind === 'credit_card') await createWritableStatements(tx, workspaceId, row);
  return toAccount(row);
}

/**
 * Cria a fatura do cartão em cada ciclo `open` ou `planned` que ainda não tem uma (com
 * `closing_date` e `due_date` de `lib/dates.ts`). Ciclos `closed` não ganham fatura. Usado ao
 * cadastrar um cartão (BE-031) e quando uma conta vira cartão (BE-033).
 */
async function createWritableStatements(tx: Tx, workspaceId: string, account: AccountRow) {
  for (const cycle of await listWritableCycles(tx, workspaceId)) {
    await insertStatement(tx, workspaceId, {
      accountId: account.id,
      cycleId: cycle.id,
      ...statementDates(cycle, account),
    });
  }
}

/**
 * Recalcula `closing_date`/`due_date` das faturas **não pagas** de ciclos **não fechados** do cartão,
 * depois de mudar `closing_day`/`due_day` (BE-033). Faturas pagas e de ciclos `closed` não mudam.
 */
async function recalcStatementDates(tx: Tx, workspaceId: string, account: AccountRow) {
  for (const st of await listRecalculableStatements(tx, workspaceId, account.id)) {
    await updateStatementDates(tx, workspaceId, st.id, statementDates(st, account));
  }
}

/**
 * `PATCH {ws}/accounts/{id}` (BE-033): edita a conta ou a desarquiva (`archived: false`).
 *
 * - Cartão precisa de `due_day` no **resultado** (atual + mudanças): `400 VALIDATION_ERROR`.
 * - Trocar `kind` de/para `credit_card` só sem lançamentos (contando os excluídos), senão
 *   `422 account_has_transactions`: o histórico do checklist mudaria de sentido.
 * - Deixar de ser cartão com fatura fechada com o valor real num ciclo não fechado:
 *   `422 account_has_closed_statements` (BE-197).
 * - Virar cartão com recorrente de receita não arquivado: `422 account_has_recurring_income`, com
 *   `recurring_template_ids` (BE-159: receita não fica em cartão).
 * - Virou cartão: ganha fatura nos ciclos `open`/`planned`. Deixou de ser cartão: perde as faturas
 *   dos ciclos não fechados (vazias, pois não há lançamentos).
 * - Cartão com `closing_day`/`due_day` mudado: recalcula as faturas não pagas de ciclos não
 *   fechados.
 *
 * Inexistente ou de outro workspace → `404 NOT_FOUND`; nome repetido entre as ativas (ao renomear
 * ou desarquivar) → `409 DUPLICATE_NAME`.
 */
export async function updateAccount(
  tx: Tx,
  workspaceId: string,
  accountId: string,
  input: UpdateAccountInput,
): Promise<AccountBody> {
  const cur = await findAccount(tx, workspaceId, accountId);
  if (!cur) throw notFound();
  const { archived, ...fields } = input;

  const nextKind = fields.kind ?? cur.kind;
  const nextDueDay = fields.due_day !== undefined ? fields.due_day : cur.due_day;
  if (nextKind === 'credit_card' && nextDueDay == null) {
    throw new ApiError(400, 'VALIDATION_ERROR', undefined, [
      { field: 'due_day', issue: 'required for credit_card' },
    ]);
  }

  const kindChanged = fields.kind !== undefined && fields.kind !== cur.kind;
  const cardChanged = kindChanged && (cur.kind === 'credit_card' || fields.kind === 'credit_card');
  if (cardChanged && (await hasTransactions(tx, workspaceId, accountId))) {
    throw businessRule('account_has_transactions');
  }
  if (cardChanged && (await hasClosedStatements(tx, workspaceId, accountId))) {
    throw businessRule('account_has_closed_statements');
  }
  if (cardChanged && fields.kind === 'credit_card') {
    const recurring = await recurringIncomeTemplateIds(tx, workspaceId, accountId);
    if (recurring.length) {
      throw businessRule('account_has_recurring_income', { recurring_template_ids: recurring });
    }
  }

  const row = await updateAccountRow(tx, workspaceId, accountId, {
    ...fields,
    archived_at: archived === false ? null : undefined,
  });
  if (!row) throw notFound();

  if (cardChanged) {
    if (row.kind === 'credit_card') await createWritableStatements(tx, workspaceId, row);
    else await deleteWritableStatements(tx, workspaceId, row.id);
  } else if (
    row.kind === 'credit_card' &&
    (row.closing_day !== cur.closing_day || row.due_day !== cur.due_day)
  ) {
    await recalcStatementDates(tx, workspaceId, row);
  }
  return toAccount(row);
}

/**
 * `DELETE {ws}/accounts/{id}` (BE-034): arquiva a conta. Lançamentos antigos continuam apontando
 * para ela; o que impede é algo **futuro** depender dela, a partir do mês atual
 * (`currentReferenceMonth`):
 *
 * - parcelamento não cancelado com parcelas futuras → `422 account_has_active_installments`, com
 *   `installment_plan_ids`;
 * - recorrente ativo → `422 account_has_active_recurring`, com `recurring_template_ids`.
 *
 * Ao arquivar, apaga as faturas vazias da conta nos ciclos `planned`. Já arquivada: nada muda
 * (idempotente). Inexistente ou de outro workspace → `404 NOT_FOUND`.
 */
export async function archiveAccount(
  tx: Tx,
  workspaceId: string,
  accountId: string,
): Promise<void> {
  const account = await findAccount(tx, workspaceId, accountId);
  if (!account) throw notFound();
  if (account.archived_at) return;

  const month = await currentReferenceMonth(tx, workspaceId);
  const plans = await activeInstallmentPlanIds(tx, workspaceId, accountId, month);
  if (plans.length) {
    throw businessRule('account_has_active_installments', { installment_plan_ids: plans });
  }
  const recurring = await activeRecurringTemplateIds(tx, workspaceId, accountId, month);
  if (recurring.length) {
    throw businessRule('account_has_active_recurring', { recurring_template_ids: recurring });
  }

  await deleteEmptyPlannedStatements(tx, workspaceId, accountId);
  await archiveAccountRow(tx, workspaceId, accountId);
}
