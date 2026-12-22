// Schemas Zod de entrada e saída: fonte única para validação, tipos e OpenAPI.
import { z } from 'zod';
import { cents as centsInput, uuid, WsParams } from '../../lib/schemas.js';

/** Parâmetros de `{ws}/budgets/{categoryId}`. */
export const BudgetParams = WsParams.extend({ categoryId: uuid });

/** Query de `GET {ws}/budgets` e de `DELETE {ws}/budgets/{categoryId}`: qual dos limites. */
export const BudgetScopeQuery = z.strictObject({
  cycle_id: uuid
    .optional()
    .describe('Os limites próprios deste ciclo. Sem o parâmetro, os limites padrão.'),
});

export type BudgetScopeInput = z.output<typeof BudgetScopeQuery>;

/** Corpo de `PUT {ws}/budgets/{categoryId}` (BE-121). */
export const PutBudgetBody = z
  .strictObject({
    amount_cents: centsInput
      .nonnegative('must be greater than or equal to 0')
      .describe('Limite de gasto por ciclo, em centavos. 0: não gastar nada aqui.'),
    cycle_id: uuid
      .nullable()
      .default(null)
      .describe('Ciclo em que o limite vale; vence o padrão só nele. `null` ou ausente: padrão.'),
  })
  .meta({
    id: 'PutBudget',
    description: 'Limite de gasto de uma categoria, padrão ou de um ciclo.',
    examples: [
      { amount_cents: 60000 },
      { amount_cents: 80000, cycle_id: 'e4000000-0000-4000-8000-000000000001' },
    ],
  });

export type PutBudgetInput = z.output<typeof PutBudgetBody>;

const budgetFields = {
  category_id: uuid,
  cycle_id: uuid.nullable().describe('Ciclo em que o limite vale; `null` é o padrão.'),
  amount_cents: z.number().int().describe('Limite de gasto por ciclo, em centavos.'),
};

const budgetExample = {
  category_id: 'd3000000-0000-4000-8000-000000000006',
  cycle_id: null,
  amount_cents: 60000,
};

/** Resposta de `PUT {ws}/budgets/{categoryId}` (BE-121). */
export const Budget = z.object(budgetFields).meta({
  id: 'Budget',
  description: 'Limite de gasto de uma categoria.',
  examples: [budgetExample],
});

export type BudgetBody = z.output<typeof Budget>;

/** Resposta de `GET {ws}/budgets` (BE-121). */
export const BudgetList = z
  .object({
    items: z
      .array(
        z.object({
          ...budgetFields,
          name: z.string().describe('Nome da categoria.'),
          code: z.string().nullable().describe('Código curto da categoria.'),
          color: z
            .string()
            .nullable()
            .describe('Cor `#RRGGBB`. Subcategoria sem cor própria devolve a cor do pai.'),
          parent_id: uuid.nullable().describe('Categoria pai, quando é subcategoria.'),
        }),
      )
      .describe('Na ordem das categorias: `sort_order` e depois nome.'),
  })
  .meta({
    id: 'BudgetList',
    description: 'Limites padrão, ou os próprios de um ciclo.',
    examples: [
      {
        items: [
          { ...budgetExample, name: 'Transporte', code: 'T', color: '#F6B26B', parent_id: null },
        ],
      },
    ],
  });

export type BudgetListBody = z.output<typeof BudgetList>;
