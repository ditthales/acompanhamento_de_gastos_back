// Regras de negócio. Recebe o `tx` da transação e chama o repositório.
import type { Tx } from '../../db/tx.js';
import { businessRule, notFound } from '../../lib/errors.js';
import { assertCycleWritable } from '../cycles/guard.js';
import { findCycleWithNeighbors } from '../cycles/repository.js';
import {
  deleteBudget as deleteBudgetRow,
  deleteBudgetClosure,
  findBudgetCategory,
  insertBudgetClosure,
  listBudgets as listBudgetRows,
  listCycleBudgets,
  upsertBudget,
} from './repository.js';
import type {
  BudgetBody,
  BudgetListBody,
  BudgetScopeInput,
  CycleBudgetsBody,
  PutBudgetInput,
} from './schemas.js';
import { budgetUsage } from './status.js';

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
 * `categoryId` nulo é o orçamento geral (D-057), aqui e nas funções abaixo.
 * Categoria arquivada: `422 archived_reference`; só de receita: `422 category_scope_mismatch`.
 * Ciclo inexistente: `422 INVALID_REFERENCE`; fechado: `409 CYCLE_CLOSED`.
 */
export async function putBudget(
  tx: Tx,
  workspaceId: string,
  categoryId: string | null,
  input: PutBudgetInput,
): Promise<BudgetBody> {
  if (categoryId !== null) {
    const category = await findBudgetCategory(tx, workspaceId, categoryId);
    if (!category) throw notFound();
    if (category.archived_at) throw businessRule('archived_reference', { field: 'category_id' });
    if (category.scope === 'income') {
      throw businessRule('category_scope_mismatch', { field: 'category_id' });
    }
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
  categoryId: string | null,
  query: BudgetScopeInput,
): Promise<void> {
  if (categoryId !== null && !(await findBudgetCategory(tx, workspaceId, categoryId))) {
    throw notFound();
  }
  if (query.cycle_id) await assertCycleWritable(tx, workspaceId, query.cycle_id);
  await deleteBudgetRow(tx, workspaceId, categoryId, query.cycle_id ?? null);
}

const STATUS_ORDER = { over: 0, near: 1, ok: 2 };

/**
 * `GET {ws}/cycles/{id}/budgets` (BE-122): gasto contra limite de cada categoria com orçamento no
 * ciclo. O limite do pai já conta as filhas, então `totals` pula a filha cujo pai tem limite. O geral
 * não repete gasto de nenhum outro. Ciclo inexistente: `404`.
 */
export async function getCycleBudgets(
  tx: Tx,
  workspaceId: string,
  cycleId: string,
): Promise<CycleBudgetsBody> {
  if (!(await findCycleWithNeighbors(tx, workspaceId, cycleId))) throw notFound();
  const rows = await listCycleBudgets(tx, workspaceId, cycleId);
  // O sort é estável: em caso de empate, fica a ordem das categorias.
  const items = rows
    .map((r) => ({ ...r, ...budgetUsage(r.limit_cents, r.spent_cents) }))
    .sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || b.percent - a.percent);

  const limited = new Set(rows.map((r) => r.category_id));
  const totals = { limit_cents: 0, spent_cents: 0, remaining_cents: 0, reserved_cents: 0 };
  for (const item of items) {
    // O reservado do pai já desconta o das filhas: aqui entram todos.
    totals.reserved_cents += item.reserved_cents;
    if (item.parent_id && limited.has(item.parent_id)) continue;
    totals.limit_cents += item.limit_cents;
    totals.spent_cents += item.spent_cents;
    totals.remaining_cents += item.remaining_cents;
  }
  return { items, totals };
}

/**
 * `POST {ws}/cycles/{id}/budgets/{categoryId}/close` e `/reopen` (BE-167): fecha ou reabre o
 * orçamento só neste ciclo. Fechado, só o gasto entra nas despesas (D-019). Ciclo inexistente ou
 * categoria sem limite nele: `404`; ciclo fechado: `409 CYCLE_CLOSED`.
 */
export async function setBudgetClosed(
  tx: Tx,
  workspaceId: string,
  cycleId: string,
  categoryId: string | null,
  closed: boolean,
): Promise<CycleBudgetsBody> {
  if (!(await findCycleWithNeighbors(tx, workspaceId, cycleId))) throw notFound();
  await assertCycleWritable(tx, workspaceId, cycleId);
  const limits = await listCycleBudgets(tx, workspaceId, cycleId);
  if (!limits.some((b) => b.category_id === categoryId)) throw notFound();
  await (closed ? insertBudgetClosure : deleteBudgetClosure)(tx, workspaceId, cycleId, categoryId);
  return getCycleBudgets(tx, workspaceId, cycleId);
}
