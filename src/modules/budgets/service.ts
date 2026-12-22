// Regras de negócio. Recebe o `tx` da transação e chama o repositório.
import type { Tx } from '../../db/tx.js';
import { businessRule, notFound } from '../../lib/errors.js';
import { assertCycleWritable } from '../cycles/guard.js';
import {
  deleteBudget as deleteBudgetRow,
  findBudgetCategory,
  listBudgets as listBudgetRows,
  upsertBudget,
} from './repository.js';
import type { BudgetBody, BudgetListBody, BudgetScopeInput, PutBudgetInput } from './schemas.js';

/** `GET {ws}/budgets` (BE-121): os limites padrão ou, com `cycle_id`, os próprios do ciclo. */
export async function listBudgets(
  tx: Tx,
  workspaceId: string,
  query: BudgetScopeInput,
): Promise<BudgetListBody> {
  return { items: await listBudgetRows(tx, workspaceId, query.cycle_id ?? null) };
}

/**
 * `PUT {ws}/budgets/{categoryId}` (BE-121): cria ou troca o limite padrão ou o de um ciclo.
 * Categoria arquivada: `422 archived_reference`; só de receita: `422 category_scope_mismatch`.
 * Ciclo inexistente: `422 INVALID_REFERENCE`; fechado: `409 CYCLE_CLOSED`.
 */
export async function putBudget(
  tx: Tx,
  workspaceId: string,
  categoryId: string,
  input: PutBudgetInput,
): Promise<BudgetBody> {
  const category = await findBudgetCategory(tx, workspaceId, categoryId);
  if (!category) throw notFound();
  if (category.archived_at) throw businessRule('archived_reference', { field: 'category_id' });
  if (category.scope === 'income') {
    throw businessRule('category_scope_mismatch', { field: 'category_id' });
  }
  if (input.cycle_id) await assertCycleWritable(tx, workspaceId, input.cycle_id);
  return upsertBudget(tx, workspaceId, { category_id: categoryId, ...input });
}

/**
 * `DELETE {ws}/budgets/{categoryId}` (BE-121): apaga o limite padrão ou, com `cycle_id`, o do
 * ciclo, que volta ao padrão. Sem limite, não faz nada. Vale também para categoria arquivada.
 */
export async function deleteBudget(
  tx: Tx,
  workspaceId: string,
  categoryId: string,
  query: BudgetScopeInput,
): Promise<void> {
  if (!(await findBudgetCategory(tx, workspaceId, categoryId))) throw notFound();
  if (query.cycle_id) await assertCycleWritable(tx, workspaceId, query.cycle_id);
  await deleteBudgetRow(tx, workspaceId, categoryId, query.cycle_id ?? null);
}
