// Regras de negócio. Recebe o `tx` da transação e chama o repositório.
import type { Tx } from '../../db/tx.js';
import { ApiError, businessRule } from '../../lib/errors.js';
import {
  findParentCandidate,
  insertCategory,
  listCategories as listCategoryRows,
  type CategoryRow,
} from './repository.js';
import type {
  CategoryBody,
  CategoryListBody,
  CreateCategoryInput,
  ListCategoriesInput,
} from './schemas.js';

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

/**
 * `POST {ws}/categories` (BE-036): cria categoria ou subcategoria. Com `parent_id`, o pai precisa
 * existir no workspace (`422 INVALID_REFERENCE`), estar ativo (`422 archived_reference`) e ser raiz
 * (`422 max_depth`: só dois níveis no MVP). Código repetido entre as ativas → `409 DUPLICATE_CODE`.
 */
export async function createCategory(
  tx: Tx,
  workspaceId: string,
  input: CreateCategoryInput,
): Promise<CategoryBody> {
  if (input.parent_id) {
    const parent = await findParentCandidate(tx, workspaceId, input.parent_id);
    if (!parent) {
      throw new ApiError(422, 'INVALID_REFERENCE', undefined, [
        { field: 'parent_id', issue: 'not_found' },
      ]);
    }
    if (parent.archived_at) throw businessRule('archived_reference', { field: 'parent_id' });
    if (parent.parent_id) throw businessRule('max_depth', { field: 'parent_id' });
  }
  return toCategory(await insertCategory(tx, workspaceId, input));
}
