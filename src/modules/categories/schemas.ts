// Schemas Zod de entrada e saída: fonte única para validação, tipos e OpenAPI.
import { z } from 'zod';
import { boolQuery, uuid } from '../../lib/schemas.js';

/** Escopo da categoria (enum `category_scope` do banco). */
export const CategoryScope = z
  .enum(['expense', 'income', 'both'], {
    error: () => "must be one of 'expense', 'income', 'both'",
  })
  .describe('Onde a categoria aparece: `expense` (despesas), `income` (receitas) ou `both`.');

export type CategoryScopeValue = z.output<typeof CategoryScope>;

const categoryExample = {
  id: 'd3000000-0000-4000-8000-000000000001',
  parent_id: null,
  code: 'CF',
  name: 'Comer fora',
  scope: 'expense',
  color: '#E06666',
  sort_order: 7,
  archived_at: null,
} as const;

/**
 * Categoria do workspace. Substitui os códigos de Tipo da planilha (`CF`, `AM`, `T`…) e as cores
 * da formatação condicional. Pode ter um nível de subcategoria (`parent_id`). Reusado pelas rotas
 * de categorias (BE-035 a BE-038).
 */
export const Category = z
  .object({
    id: uuid,
    parent_id: uuid
      .nullable()
      .describe('Categoria pai, quando é subcategoria (um nível só); `null` na raiz.'),
    code: z
      .string()
      .nullable()
      .describe('Código curto, como na planilha (`CF`, `AM`); único entre as não arquivadas.'),
    name: z.string().describe('Nome da categoria.'),
    scope: CategoryScope,
    color: z
      .string()
      .nullable()
      .describe('Cor `#RRGGBB`. Subcategoria sem cor própria devolve a cor do pai.'),
    sort_order: z.number().int().describe('Posição nas listas e seletores (menor primeiro).'),
    archived_at: z.iso
      .datetime({ offset: true })
      .nullable()
      .describe('Quando a categoria foi arquivada; `null` se está ativa.'),
  })
  .meta({ id: 'Category', description: 'Categoria ou subcategoria.', examples: [categoryExample] });

export type CategoryBody = z.output<typeof Category>;

/** Resposta de `GET {ws}/categories` (BE-035). */
export const CategoryList = z
  .object({
    items: z
      .array(Category)
      .describe(
        'Lista plana em ordem de `sort_order` e depois por nome, sem diferenciar maiúsculas. ' +
          'Subcategorias têm `parent_id`; o cliente monta a árvore.',
      ),
  })
  .meta({
    id: 'CategoryList',
    description: 'Categorias do workspace.',
    examples: [
      {
        items: [
          {
            id: 'd3000000-0000-4000-8000-000000000003',
            parent_id: null,
            code: 'T',
            name: 'Transporte',
            scope: 'expense',
            color: '#F6B26B',
            sort_order: 6,
            archived_at: null,
          },
          {
            id: 'd3000000-0000-4000-8000-000000000010',
            parent_id: 'd3000000-0000-4000-8000-000000000003',
            code: 'TG',
            name: 'Gasolina',
            scope: 'expense',
            color: '#F6B26B',
            sort_order: 0,
            archived_at: null,
          },
          {
            id: 'd3000000-0000-4000-8000-000000000011',
            parent_id: 'd3000000-0000-4000-8000-000000000003',
            code: 'TU',
            name: 'Uber',
            scope: 'expense',
            color: '#F6B26B',
            sort_order: 1,
            archived_at: null,
          },
        ],
      },
    ],
  });

export type CategoryListBody = z.output<typeof CategoryList>;

/** Query de `GET {ws}/categories` (BE-035). */
export const ListCategoriesQuery = z.strictObject({
  include_archived: boolQuery
    .default(false)
    .describe('`true` inclui as categorias arquivadas. Padrão `false`.'),
  scope: z
    .enum(['expense', 'income'], { error: () => "must be one of 'expense', 'income'" })
    .optional()
    .describe(
      'Filtra pelo escopo. `expense` traz `expense` e `both`; `income` traz `income` e `both`. ' +
        'Sem o parâmetro, todas.',
    ),
});

export type ListCategoriesInput = z.output<typeof ListCategoriesQuery>;
