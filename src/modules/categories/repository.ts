// Só SQL. Funções pequenas, nomeadas pelo que fazem.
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
