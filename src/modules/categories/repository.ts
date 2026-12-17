// Só SQL. Funções pequenas, nomeadas pelo que fazem.
import type { Tx } from '../../db/tx.js';
import type { CategoryScopeValue } from './schemas.js';

export interface CategoryRow {
  id: string;
  parent_id: string | null;
  code: string | null;
  name: string;
  scope: CategoryScopeValue;
  color: string | null;
  sort_order: number;
  archived_at: Date | null;
}

/**
 * Colunas devolvidas em toda leitura de categoria, com `c` = a categoria e `p` = o pai
 * (`LEFT JOIN categories p ON p.id = c.parent_id`). Subcategoria sem cor herda a do pai.
 */
export function categoryColumns(c = 'c', p = 'p') {
  return `${c}.id, ${c}.parent_id, ${c}.code, ${c}.name, ${c}.scope,
          COALESCE(${c}.color, ${p}.color) AS color, ${c}.sort_order, ${c}.archived_at`;
}

/**
 * `GET {ws}/categories` (BE-035): lista plana por `sort_order`, depois por nome sem diferenciar
 * maiúsculas e por `id` para desempate estável. `scope` traz também as `both`; ausente = todas.
 */
export async function listCategories(
  tx: Tx,
  workspaceId: string,
  includeArchived: boolean,
  scope: CategoryScopeValue | undefined,
): Promise<CategoryRow[]> {
  const { rows } = await tx.query<CategoryRow>(
    `SELECT ${categoryColumns()}
       FROM categories c
       LEFT JOIN categories p ON p.workspace_id = c.workspace_id AND p.id = c.parent_id
      WHERE c.workspace_id = $1
        AND ($2::boolean OR c.archived_at IS NULL)
        AND ($3::category_scope IS NULL OR c.scope IN ($3::category_scope, 'both'))
      ORDER BY c.sort_order, lower(c.name), c.id`,
    [workspaceId, includeArchived, scope ?? null],
  );
  return rows;
}
