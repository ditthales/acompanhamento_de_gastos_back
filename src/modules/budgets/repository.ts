// Só SQL. Funções pequenas, nomeadas pelo que fazem.
import type { Tx } from '../../db/tx.js';
import type { CategoryScopeValue } from '../categories/schemas.js';
import type { BudgetBody, BudgetListBody, CycleBudgetsBody } from './schemas.js';

/** Nome do orçamento geral (D-057), o mesmo do item dele em `cycle_checklist` (migração 057). */
export const GENERAL_NAME = 'Gastos gerais';

/**
 * Categoria que vai receber o limite, travada com `FOR SHARE`: ninguém a arquiva entre a
 * conferência e a gravação. `undefined` se não existe ou é de outro workspace.
 */
export async function findBudgetCategory(
  tx: Tx,
  workspaceId: string,
  categoryId: string,
): Promise<{ scope: CategoryScopeValue; archived_at: Date | null } | undefined> {
  const { rows } = await tx.query<{ scope: CategoryScopeValue; archived_at: Date | null }>(
    `SELECT scope, archived_at FROM categories WHERE workspace_id = $1 AND id = $2 FOR SHARE`,
    [workspaceId, categoryId],
  );
  return rows[0];
}

/** Limites padrão (`cycleId` nulo) ou os próprios de um ciclo: o geral e as categorias, na ordem delas. */
export async function listBudgets(
  tx: Tx,
  workspaceId: string,
  cycleId: string | null,
): Promise<BudgetListBody['items']> {
  const { rows } = await tx.query<BudgetListBody['items'][number]>(
    `SELECT b.category_id, b.cycle_id, b.amount_cents,
            COALESCE(c.name, '${GENERAL_NAME}') AS name, c.code,
            COALESCE(c.color, p.color) AS color, c.parent_id
       FROM budgets b
       LEFT JOIN categories c ON c.workspace_id = b.workspace_id AND c.id = b.category_id
       LEFT JOIN categories p ON p.workspace_id = c.workspace_id AND p.id = c.parent_id
      WHERE b.workspace_id = $1 AND b.cycle_id IS NOT DISTINCT FROM $2::uuid
      ORDER BY c.sort_order NULLS FIRST, lower(c.name), c.id`,
    [workspaceId, cycleId],
  );
  return rows;
}

/** Limite que vale no ciclo e o gasto, com os dados da categoria (view `cycle_budgets`). */
export type CycleBudgetRow = Omit<
  CycleBudgetsBody['items'][number],
  'remaining_cents' | 'percent' | 'status'
>;

/**
 * Limites que valem no ciclo e quanto já foi gasto em cada um: o geral e as categorias, na ordem
 * delas. Em ciclo fechado, só os guardados nele: a view não junta os limites padrão (D-008).
 */
export async function listCycleBudgets(
  tx: Tx,
  workspaceId: string,
  cycleId: string,
): Promise<CycleBudgetRow[]> {
  const { rows } = await tx.query<CycleBudgetRow>(
    `SELECT b.category_id, COALESCE(c.name, '${GENERAL_NAME}') AS name, c.code,
            COALESCE(c.color, p.color) AS color, c.parent_id,
            b.limit_cents, b.is_override, b.spent_cents, b.reserved_cents, b.is_closed
       FROM cycle_budgets b
       LEFT JOIN categories c ON c.workspace_id = b.workspace_id AND c.id = b.category_id
       LEFT JOIN categories p ON p.workspace_id = c.workspace_id AND p.id = c.parent_id
      WHERE b.workspace_id = $1 AND b.cycle_id = $2
      ORDER BY c.sort_order NULLS FIRST, lower(c.name), c.id`,
    [workspaceId, cycleId],
  );
  return rows;
}

/** Cria ou troca o limite da categoria, ou o geral, naquele escopo. */
export async function upsertBudget(
  tx: Tx,
  workspaceId: string,
  budget: BudgetBody,
): Promise<BudgetBody> {
  const { rows } = await tx.query<BudgetBody>(
    `INSERT INTO budgets (workspace_id, category_id, cycle_id, amount_cents)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT ON CONSTRAINT budgets_once DO UPDATE SET amount_cents = EXCLUDED.amount_cents
     RETURNING category_id, cycle_id, amount_cents`,
    [workspaceId, budget.category_id, budget.cycle_id, budget.amount_cents],
  );
  return rows[0]!;
}

/** Fecha o orçamento da categoria no ciclo (BE-167). Já fechado: nada muda. */
export async function insertBudgetClosure(
  tx: Tx,
  workspaceId: string,
  cycleId: string,
  categoryId: string | null,
): Promise<void> {
  await tx.query(
    `INSERT INTO budget_closures (workspace_id, cycle_id, category_id) VALUES ($1, $2, $3)
     ON CONFLICT DO NOTHING`,
    [workspaceId, cycleId, categoryId],
  );
}

/** Reabre o orçamento da categoria no ciclo (BE-167). */
export async function deleteBudgetClosure(
  tx: Tx,
  workspaceId: string,
  cycleId: string,
  categoryId: string | null,
): Promise<void> {
  await tx.query(
    `DELETE FROM budget_closures
      WHERE workspace_id = $1 AND cycle_id = $2 AND category_id IS NOT DISTINCT FROM $3::uuid`,
    [workspaceId, cycleId, categoryId],
  );
}

/**
 * Apaga os fechamentos que ficaram sem limite, para um limite novo não nascer fechado (BE-167).
 * Chamar depois de apagar limites. Ciclo fechado não muda.
 */
async function deleteOrphanClosures(tx: Tx, workspaceId: string): Promise<void> {
  await tx.query(
    `DELETE FROM budget_closures x
      USING cycles c
      WHERE x.workspace_id = $1 AND c.id = x.cycle_id AND c.status <> 'closed'
        AND NOT EXISTS (SELECT 1 FROM budgets b
                         WHERE b.workspace_id = x.workspace_id
                           AND b.category_id IS NOT DISTINCT FROM x.category_id
                           AND (b.cycle_id = x.cycle_id OR b.cycle_id IS NULL))`,
    [workspaceId],
  );
}

/** Apaga o limite da categoria naquele escopo, se houver. */
export async function deleteBudget(
  tx: Tx,
  workspaceId: string,
  categoryId: string | null,
  cycleId: string | null,
): Promise<void> {
  await tx.query(
    `DELETE FROM budgets
      WHERE workspace_id = $1 AND category_id IS NOT DISTINCT FROM $2::uuid
        AND cycle_id IS NOT DISTINCT FROM $3::uuid`,
    [workspaceId, categoryId, cycleId],
  );
  await deleteOrphanClosures(tx, workspaceId);
}

/**
 * Categoria arquivada (BE-038): apaga o limite padrão dela e das subcategorias, que não deve valer
 * nos próximos ciclos. Os limites próprios de um ciclo ficam.
 */
export async function deleteDefaultBudgetsOfTree(
  tx: Tx,
  workspaceId: string,
  categoryId: string,
): Promise<void> {
  await tx.query(
    `DELETE FROM budgets
      WHERE workspace_id = $1 AND cycle_id IS NULL
        AND category_id IN (SELECT id FROM categories
                             WHERE workspace_id = $1 AND (id = $2 OR parent_id = $2))`,
    [workspaceId, categoryId],
  );
  await deleteOrphanClosures(tx, workspaceId);
}

/**
 * Fechamento do ciclo (BE-056): grava nele os limites padrão de agora, para mudar o padrão depois
 * não alterar o histórico. Onde o ciclo já tem limite próprio, nada muda. Chamar **antes** de
 * fechar: ciclo fechado não aceita escrita.
 */
export async function freezeBudgets(tx: Tx, workspaceId: string, cycleId: string): Promise<void> {
  await tx.query(
    `INSERT INTO budgets (workspace_id, category_id, cycle_id, amount_cents)
     SELECT workspace_id, category_id, $2, amount_cents
       FROM budgets
      WHERE workspace_id = $1 AND cycle_id IS NULL
     ON CONFLICT ON CONSTRAINT budgets_once DO NOTHING`,
    [workspaceId, cycleId],
  );
}
