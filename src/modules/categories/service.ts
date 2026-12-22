// Regras de negócio. Recebe o `tx` da transação e chama o repositório.
import type { Tx } from '../../db/tx.js';
import { ApiError, businessRule, notFound } from '../../lib/errors.js';
import { deleteDefaultBudgetsOfTree } from '../budgets/repository.js';
import {
  archiveCategoryTree,
  findCategoryForUpdate,
  findParentCandidate,
  hasChildren,
  hasTransactionsOfType,
  insertCategory,
  listCategories as listCategoryRows,
  updateCategory as updateCategoryRow,
  type CategoryRow,
} from './repository.js';
import type {
  CategoryBody,
  CategoryListBody,
  CreateCategoryInput,
  ListCategoriesInput,
  UpdateCategoryInput,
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
  if (input.parent_id) await checkParent(tx, workspaceId, input.parent_id);
  return toCategory(await insertCategory(tx, workspaceId, input));
}

/**
 * Confere a categoria que vai ser pai: existe no workspace (`422 INVALID_REFERENCE`), está ativa
 * (`422 archived_reference`) e é raiz (`422 max_depth`). Trava o pai com `FOR SHARE`.
 */
async function checkParent(tx: Tx, workspaceId: string, parentId: string): Promise<void> {
  const parent = await findParentCandidate(tx, workspaceId, parentId);
  if (!parent) {
    throw new ApiError(422, 'INVALID_REFERENCE', undefined, [
      { field: 'parent_id', issue: 'not_found' },
    ]);
  }
  if (parent.archived_at) throw businessRule('archived_reference', { field: 'parent_id' });
  if (parent.parent_id) throw businessRule('max_depth', { field: 'parent_id' });
}

/**
 * `PATCH {ws}/categories/{id}` (BE-037): renomeia, troca código, cor, ordem ou escopo, move para
 * baixo de outra categoria (ou para a raiz, com `parent_id: null`) e desarquiva (`archived: false`).
 *
 * - Novo pai: as regras do `POST` (existe, ativo, raiz) e mais duas de `max_depth`: não pode ser a
 *   própria categoria, e categoria com subcategorias (mesmo arquivadas) não vira subcategoria.
 * - `scope` que deixaria lançamentos fora do escopo é recusado (`422 scope_in_use`): `income` com
 *   despesas, `expense` com receitas. Mudar para `both` sempre pode.
 * - Desarquivar uma subcategoria de pai arquivado → `422 archived_reference` (desarquive o pai).
 *
 * Inexistente ou de outro workspace → `404 NOT_FOUND`; código repetido entre as ativas (ao trocar
 * ou desarquivar) → `409 DUPLICATE_CODE`.
 */
export async function updateCategory(
  tx: Tx,
  workspaceId: string,
  categoryId: string,
  input: UpdateCategoryInput,
): Promise<CategoryBody> {
  const cur = await findCategoryForUpdate(tx, workspaceId, categoryId);
  if (!cur) throw notFound();
  const { archived, ...fields } = input;

  const parentChanged = fields.parent_id !== undefined && fields.parent_id !== cur.parent_id;
  if (parentChanged && fields.parent_id) {
    if (fields.parent_id === categoryId) throw businessRule('max_depth', { field: 'parent_id' });
    await checkParent(tx, workspaceId, fields.parent_id);
    if (await hasChildren(tx, workspaceId, categoryId)) {
      throw businessRule('max_depth', { field: 'parent_id' });
    }
  }

  if (archived === false && cur.archived_at && !parentChanged && cur.parent_id) {
    const parent = await findParentCandidate(tx, workspaceId, cur.parent_id);
    if (parent?.archived_at) throw businessRule('archived_reference', { field: 'parent_id' });
  }

  if (fields.scope && fields.scope !== cur.scope && fields.scope !== 'both') {
    const incompatible = fields.scope === 'income' ? 'expense' : 'income';
    if (await hasTransactionsOfType(tx, workspaceId, categoryId, incompatible)) {
      throw businessRule('scope_in_use', { field: 'scope' });
    }
  }

  const row = await updateCategoryRow(tx, workspaceId, categoryId, {
    ...fields,
    archived_at: archived === false ? null : undefined,
  });
  if (!row) throw notFound();
  return toCategory(row);
}

/**
 * `DELETE {ws}/categories/{id}` (BE-038): arquiva a categoria. Categoria-pai leva as subcategorias
 * junto. Lançamentos antigos continuam apontando para ela (os gráficos de ciclos antigos ainda a
 * mostram); ela só some dos seletores. Parcelamento ou recorrente ativo **não** bloqueia: as
 * próximas parcelas e itens continuam com a categoria arquivada. O orçamento padrão dela e das
 * subcategorias é apagado (BE-121); os próprios de um ciclo ficam.
 *
 * Trava a categoria com `FOR UPDATE`, então nenhum `POST` cria uma subcategoria nela no meio do
 * arquivamento (o `POST` trava o pai com `FOR SHARE` e confere se está ativo). Já arquivada: nada
 * muda (idempotente). Inexistente ou de outro workspace → `404 NOT_FOUND`.
 */
export async function archiveCategory(
  tx: Tx,
  workspaceId: string,
  categoryId: string,
): Promise<void> {
  const cur = await findCategoryForUpdate(tx, workspaceId, categoryId);
  if (!cur) throw notFound();
  await archiveCategoryTree(tx, workspaceId, categoryId);
  await deleteDefaultBudgetsOfTree(tx, workspaceId, categoryId);
}
