// Só SQL. Funções pequenas, nomeadas pelo que fazem.
import { buildPatch } from '../../db/patch.js';
import type { Tx } from '../../db/tx.js';
import type { CategoryScopeValue, CreateCategoryInput } from './schemas.js';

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

/** O que o serviço precisa saber de uma categoria para usá-la como pai (BE-036). */
export interface ParentCandidateRow {
  id: string;
  parent_id: string | null;
  archived_at: Date | null;
}

/**
 * Categoria do workspace candidata a pai, travada com `FOR SHARE` até o fim da transação: assim
 * ninguém a transforma em subcategoria ou a arquiva no meio da criação. `undefined` se não existe
 * ou é de outro workspace.
 */
export async function findParentCandidate(
  tx: Tx,
  workspaceId: string,
  categoryId: string,
): Promise<ParentCandidateRow | undefined> {
  const { rows } = await tx.query<ParentCandidateRow>(
    `SELECT id, parent_id, archived_at FROM categories
      WHERE workspace_id = $1 AND id = $2
        FOR SHARE`,
    [workspaceId, categoryId],
  );
  return rows[0];
}

/**
 * `POST {ws}/categories` (BE-036): grava a categoria (`id` do cliente ou gerado pelo banco) e a
 * devolve com `categoryColumns` (cor herdada do pai). Código repetido entre as ativas lança
 * `23505 categories_code_per_ws` (`409 DUPLICATE_CODE`).
 */
export async function insertCategory(
  tx: Tx,
  workspaceId: string,
  input: CreateCategoryInput,
): Promise<CategoryRow> {
  const { rows } = await tx.query<CategoryRow>(
    `WITH c AS (
       INSERT INTO categories (id, workspace_id, parent_id, code, name, scope, color, sort_order)
       VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, $3, $4, $5, $6, $7, $8)
       RETURNING *
     )
     SELECT ${categoryColumns()}
       FROM c
       LEFT JOIN categories p ON p.workspace_id = c.workspace_id AND p.id = c.parent_id`,
    [
      input.id ?? null,
      workspaceId,
      input.parent_id ?? null,
      input.code ?? null,
      input.name,
      input.scope,
      input.color ?? null,
      input.sort_order ?? 0,
    ],
  );
  return rows[0]!;
}

/** Estado atual de uma categoria, como o `PATCH` (BE-037) precisa para validar as mudanças. */
export interface CurrentCategoryRow {
  id: string;
  parent_id: string | null;
  scope: CategoryScopeValue;
  archived_at: Date | null;
}

/**
 * Categoria do workspace travada com `FOR UPDATE` até o fim da transação: ninguém cria uma
 * subcategoria embaixo dela (o `POST` trava o pai com `FOR SHARE`) nem a move enquanto o `PATCH`
 * valida. `undefined` se não existe ou é de outro workspace.
 */
export async function findCategoryForUpdate(
  tx: Tx,
  workspaceId: string,
  categoryId: string,
): Promise<CurrentCategoryRow | undefined> {
  const { rows } = await tx.query<CurrentCategoryRow>(
    `SELECT id, parent_id, scope, archived_at FROM categories
      WHERE workspace_id = $1 AND id = $2
        FOR UPDATE`,
    [workspaceId, categoryId],
  );
  return rows[0];
}

/**
 * A categoria tem subcategorias, contando as arquivadas? Uma arquivada pode ser desarquivada
 * depois, e aí ficaria no terceiro nível: por isso conta (BE-037, `max_depth`).
 */
export async function hasChildren(
  tx: Tx,
  workspaceId: string,
  categoryId: string,
): Promise<boolean> {
  const { rows } = await tx.query<{ exists: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM categories WHERE workspace_id = $1 AND parent_id = $2)`,
    [workspaceId, categoryId],
  );
  return rows[0]!.exists;
}

/**
 * Há lançamentos não excluídos do tipo `type` nesta categoria? Bloqueia a troca de `scope` que os
 * deixaria fora do escopo (BE-037, `scope_in_use`).
 */
export async function hasTransactionsOfType(
  tx: Tx,
  workspaceId: string,
  categoryId: string,
  type: 'expense' | 'income',
): Promise<boolean> {
  const { rows } = await tx.query<{ exists: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM transactions
        WHERE workspace_id = $1 AND category_id = $2 AND type = $3::entry_type
          AND deleted_at IS NULL
     )`,
    [workspaceId, categoryId, type],
  );
  return rows[0]!.exists;
}

/** Colunas que o `PATCH` (BE-037) pode mudar. `archived_at: null` desarquiva. */
export interface UpdateCategoryFields {
  name?: string | undefined;
  code?: string | null | undefined;
  scope?: CategoryScopeValue | undefined;
  color?: string | null | undefined;
  parent_id?: string | null | undefined;
  sort_order?: number | undefined;
  archived_at?: null | undefined;
}

/**
 * `PATCH {ws}/categories/{id}` (BE-037): atualiza só as colunas enviadas (`buildPatch`) e devolve
 * a categoria com `categoryColumns` (cor herdada do pai). Sem nenhum campo, só lê. `undefined` se
 * não existe no workspace. Código repetido entre as ativas (ao trocar ou ao desarquivar) lança
 * `23505 categories_code_per_ws` (`409 DUPLICATE_CODE`).
 */
export async function updateCategory(
  tx: Tx,
  workspaceId: string,
  categoryId: string,
  fields: UpdateCategoryFields,
): Promise<CategoryRow | undefined> {
  const patch = buildPatch({ ...fields }, 3);
  const target = patch
    ? `UPDATE categories SET ${patch.set} WHERE workspace_id = $1 AND id = $2 RETURNING *`
    : `SELECT * FROM categories WHERE workspace_id = $1 AND id = $2`;
  const { rows } = await tx.query<CategoryRow>(
    `WITH c AS (${target})
     SELECT ${categoryColumns()}
       FROM c
       LEFT JOIN categories p ON p.workspace_id = c.workspace_id AND p.id = c.parent_id`,
    [workspaceId, categoryId, ...(patch?.values ?? [])],
  );
  return rows[0];
}

/**
 * `DELETE {ws}/categories/{id}` (BE-038): arquiva a categoria e as subcategorias dela numa só
 * instrução. Idempotente: as já arquivadas ficam com o `archived_at` original.
 */
export async function archiveCategoryTree(
  tx: Tx,
  workspaceId: string,
  categoryId: string,
): Promise<void> {
  await tx.query(
    `UPDATE categories SET archived_at = now()
      WHERE workspace_id = $1 AND (id = $2 OR parent_id = $2) AND archived_at IS NULL`,
    [workspaceId, categoryId],
  );
}
