// Regras de negócio. Recebe o `tx` da transação e chama o repositório.
import type { Tx } from '../../db/tx.js';
import { listCategories as listCategoryRows, type CategoryRow } from './repository.js';
import type { CategoryBody, CategoryListBody, ListCategoriesInput } from './schemas.js';

/** Linha do banco → `Category` da API (`archived_at` em ISO 8601). Usado por todas as rotas. */
export function toCategory(row: CategoryRow): CategoryBody {
  return {
    id: row.id,
    parent_id: row.parent_id,
    code: row.code,
    name: row.name,
    scope: row.scope,
    color: row.color,
    sort_order: row.sort_order,
    archived_at: row.archived_at ? row.archived_at.toISOString() : null,
  };
}

/** `GET {ws}/categories` (BE-035): categorias e subcategorias, com filtro opcional por escopo. */
export async function listCategories(
  tx: Tx,
  workspaceId: string,
  query: ListCategoriesInput,
): Promise<CategoryListBody> {
  const rows = await listCategoryRows(tx, workspaceId, query.include_archived, query.scope);
  return { items: rows.map(toCategory) };
}
