// Schemas Zod de entrada e saída: fonte única para validação, tipos e OpenAPI.
import { z } from 'zod';
import { boolQuery, color, uuid } from '../../lib/schemas.js';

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

/**
 * Campos editáveis de uma categoria, comuns ao `POST` (BE-036) e ao `PATCH` (BE-037). No `POST`,
 * `name` é obrigatório e `scope` tem padrão `expense`; no `PATCH`, tudo é opcional.
 */
const categoryFields = {
  name: z
    .string({ error: (issue) => (issue.input === undefined ? 'required' : 'must be a string') })
    .trim()
    .min(1, 'must be at least 1 character')
    .max(40, 'must be at most 40 characters')
    .describe('Nome da categoria, 1 a 40 caracteres, sem espaços nas pontas (são removidos).'),
  code: z
    .string({ error: () => 'must be a string' })
    .regex(/^[A-Za-z0-9]{1,8}$/, 'must be 1 to 8 letters or digits')
    .transform((s) => s.toUpperCase())
    .nullable()
    .optional()
    .describe(
      'Código curto para lançar rápido (`LK`), 1 a 8 letras ou dígitos, gravado em maiúsculas. ' +
        'Único entre as não arquivadas do workspace (`409 DUPLICATE_CODE`).',
    ),
  color: color
    .nullable()
    .optional()
    .describe('Cor `#RRGGBB`. Subcategoria sem cor devolve a do pai na resposta.'),
  parent_id: uuid
    .nullable()
    .optional()
    .describe(
      'Categoria pai, do mesmo workspace, ativa e **sem pai** (só dois níveis). Inexistente dá ' +
        '`422 INVALID_REFERENCE`; arquivada, `422 archived_reference`; subcategoria, ' +
        '`422 max_depth`.',
    ),
  sort_order: z
    .number({ error: () => 'must be an integer' })
    .int('must be an integer')
    .optional()
    .describe('Posição nas listas e seletores (menor primeiro). Padrão 0.'),
};

/**
 * Corpo de `POST {ws}/categories` (BE-036). `code` é gravado em maiúsculas e é único entre as não
 * arquivadas (`409 DUPLICATE_CODE`). `parent_id` aponta para uma categoria **raiz** do mesmo
 * workspace: só dois níveis no MVP (`422 BUSINESS_RULE`, `issue: "max_depth"`).
 */
export const CreateCategoryBody = z
  .strictObject({
    id: uuid.optional().describe('Gerado pelo cliente (opcional). Repetido dá `409 DUPLICATE_ID`.'),
    ...categoryFields,
    scope: CategoryScope.default('expense'),
  })
  .meta({
    id: 'CreateCategory',
    description: 'Cria uma categoria ou subcategoria.',
    examples: [
      { code: 'LK', name: 'Pet', color: '#A64D79' },
      { code: 'TU', name: 'Uber', parent_id: 'd3000000-0000-4000-8000-000000000003' },
    ],
  });

export type CreateCategoryInput = z.output<typeof CreateCategoryBody>;

/**
 * Corpo de `PATCH {ws}/categories/{id}` (BE-037). Todos os campos de `CreateCategory` opcionais
 * (sem `id`); `{}` devolve a categoria como está. `archived` só aceita `false` (desarquivar):
 * arquivar é pelo `DELETE` (BE-038). `parent_id: null` promove a subcategoria a raiz.
 */
export const UpdateCategoryBody = z
  .strictObject({
    ...categoryFields,
    name: categoryFields.name.optional(),
    scope: CategoryScope.optional(),
    parent_id: categoryFields.parent_id.describe(
      'Move a categoria para baixo de outra, do mesmo workspace, ativa e **sem pai**; `null` a ' +
        'torna raiz. Inexistente dá `422 INVALID_REFERENCE`; arquivada, ' +
        '`422 archived_reference`; pai que é subcategoria, a própria categoria ou categoria que ' +
        'tem subcategorias, `422 max_depth`.',
    ),
    archived: z
      .literal(false, { error: () => 'must be false (use DELETE to archive)' })
      .optional()
      .describe(
        '`false` desarquiva a categoria. Arquivar é pelo `DELETE`. Desarquivar com outra ativa ' +
          'de mesmo código dá `409 DUPLICATE_CODE`; subcategoria de pai arquivado, ' +
          '`422 archived_reference`.',
      ),
  })
  .meta({
    id: 'UpdateCategory',
    description:
      'Edita uma categoria ou a desarquiva. Só os campos enviados mudam (`null` apaga um ' +
      'opcional).',
    examples: [
      { name: 'Restaurantes' },
      { code: 'RS', color: '#CC0000' },
      { scope: 'both' },
      { parent_id: 'd3000000-0000-4000-8000-000000000003' },
      { archived: false },
    ],
  });

export type UpdateCategoryInput = z.output<typeof UpdateCategoryBody>;
