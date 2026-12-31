// Schemas Zod de entrada e saída: fonte única para validação, tipos e OpenAPI.
import { z } from 'zod';
import { cents as centsInput, uuid, WsIdParams, WsParams } from '../../lib/schemas.js';

/** No lugar do id da categoria, é o orçamento geral (D-057). */
const GENERAL = 'general';

const budgetTarget = z
  .union([uuid, z.literal(GENERAL)], { error: () => "must be a UUID or 'general'" })
  .describe('Id da categoria, ou `general` para o orçamento geral.');

/** O que a URL chama de `general` é o orçamento sem categoria. */
export const budgetCategoryId = (target: string): string | null =>
  target === GENERAL ? null : target;

/** Parâmetros de `{ws}/budgets/{categoryId}`. */
export const BudgetParams = WsParams.extend({ categoryId: budgetTarget });

/** Parâmetros de `{ws}/cycles/{id}/budgets/{categoryId}/close` e `/reopen` (BE-167). */
export const CycleBudgetParams = WsIdParams.extend({ categoryId: budgetTarget });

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
    description: 'Limite de gasto de uma categoria ou geral, padrão ou de um ciclo.',
    examples: [
      { amount_cents: 60000 },
      { amount_cents: 80000, cycle_id: 'e4000000-0000-4000-8000-000000000001' },
    ],
  });

export type PutBudgetInput = z.output<typeof PutBudgetBody>;

const categoryId = uuid.nullable().describe('`null` é o orçamento geral.');

const budgetFields = {
  category_id: categoryId,
  cycle_id: uuid.nullable().describe('Ciclo em que o limite vale; `null` é o padrão.'),
  amount_cents: z.number().int().describe('Limite de gasto por ciclo, em centavos.'),
};

/** Categoria do limite, como as listas de orçamentos a mostram. */
const budgetCategoryFields = {
  name: z.string().describe('Nome da categoria. O orçamento geral vem como "Gastos gerais".'),
  code: z.string().nullable().describe('Código curto da categoria.'),
  color: z
    .string()
    .nullable()
    .describe('Cor `#RRGGBB`. Subcategoria sem cor própria devolve a cor do pai.'),
  parent_id: uuid.nullable().describe('Categoria pai, quando é subcategoria.'),
};

const budgetExample = {
  category_id: 'd3000000-0000-4000-8000-000000000006',
  cycle_id: null,
  amount_cents: 60000,
};

/** Resposta de `PUT {ws}/budgets/{categoryId}` (BE-121). */
export const Budget = z.object(budgetFields).meta({
  id: 'Budget',
  description: 'Limite de gasto de uma categoria, ou o geral.',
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
          ...budgetCategoryFields,
        }),
      )
      .describe('O geral e depois as categorias, na ordem delas: `sort_order` e nome.'),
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

/** Situação do gasto contra o limite (BE-122). */
export const BudgetStatus = z
  .enum(['ok', 'near', 'over'])
  .describe(
    '`ok`: abaixo de 80% do limite; `near`: de 80% até o limite, inclusive; `over`: acima dele.',
  );

export type BudgetStatusValue = z.output<typeof BudgetStatus>;

const usageFields = {
  limit_cents: z.number().int().describe('Limite que vale no ciclo.'),
  spent_cents: z
    .number()
    .int()
    .describe('A minha parte das despesas do ciclo. Negativo se houver mais estornos que gastos.'),
  remaining_cents: z.number().int().describe('Limite − gasto. Negativo quando passou do limite.'),
  reserved_cents: z
    .number()
    .int()
    .describe(
      'Quanto ainda entra nas despesas do ciclo além do gasto: o que falta gastar do limite. 0 com ' +
        'o orçamento fechado, esgotado ou em ciclo fechado. No pai, já sem o reservado das filhas.',
    ),
};

/** Resposta de `GET {ws}/cycles/{id}/budgets` (BE-122). */
export const CycleBudgets = z
  .object({
    items: z
      .array(
        z.object({
          category_id: categoryId,
          ...budgetCategoryFields,
          ...usageFields,
          is_override: z.boolean().describe('`true` se o limite é próprio deste ciclo.'),
          is_closed: z
            .boolean()
            .describe('Orçamento fechado neste ciclo: só o gasto entra nas despesas.'),
          percent: z
            .number()
            .describe(
              'Gasto ÷ limite, com 3 casas; passa de 1 acima do limite. Limite 0: 0 sem gasto e 1 ' +
                'com gasto. Gasto negativo: 0.',
            ),
          status: BudgetStatus,
        }),
      )
      .describe('`over`, depois `near`, depois `ok`; em cada um, maior `percent` primeiro.'),
    totals: z
      .object(usageFields)
      .describe(
        'Soma sem repetição: subcategoria cujo pai também tem limite não entra. `reserved_cents` ' +
          'soma todos, porque o do pai já desconta o das filhas.',
      ),
  })
  .meta({
    id: 'CycleBudgets',
    description: 'Gasto contra limite de cada orçamento do ciclo.',
    examples: [
      {
        items: [
          {
            category_id: budgetExample.category_id,
            name: 'Transporte',
            code: 'T',
            color: '#F6B26B',
            parent_id: null,
            limit_cents: 60000,
            is_override: false,
            spent_cents: 52000,
            remaining_cents: 8000,
            reserved_cents: 8000,
            is_closed: false,
            percent: 0.867,
            status: 'near',
          },
        ],
        totals: {
          limit_cents: 60000,
          spent_cents: 52000,
          remaining_cents: 8000,
          reserved_cents: 8000,
        },
      },
    ],
  });

export type CycleBudgetsBody = z.output<typeof CycleBudgets>;
