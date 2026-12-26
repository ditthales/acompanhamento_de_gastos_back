import { z } from 'zod';
import { month, uuid } from '../../lib/schemas.js';
import { CycleStatus } from '../cycles/schemas.js';

/** Quantos ciclos cabem numa comparação. */
const MAX_CYCLES = 24;

const lastError = () => `must be an integer between 1 and ${MAX_CYCLES}`;

/** Meses de `from` até `to`, contando os dois. */
function monthsBetween(from: string, to: string): number {
  const index = (m: string) => Number(m.slice(0, 4)) * 12 + Number(m.slice(5, 7));
  return index(to) - index(from) + 1;
}

/** Query de `GET {ws}/reports/cycles` (BE-161). */
export const CompareCyclesQuery = z
  .strictObject({
    from: month
      .optional()
      .describe('Primeiro mês de referência (dia 1, `YYYY-MM-01`). Junto com `to`.'),
    to: month
      .optional()
      .describe('Último mês de referência (dia 1, `YYYY-MM-01`). Junto com `from`.'),
    last: z.coerce
      .number({ error: lastError })
      .int(lastError())
      .min(1, lastError())
      .max(MAX_CYCLES, lastError())
      .optional()
      .describe(
        `Os últimos ciclos já começados (atual e fechados), de 1 a ${MAX_CYCLES}. Padrão 6. Não ` +
          'vale junto com `from` e `to`.',
      ),
    group_by: z
      .enum(['category', 'parent'], { error: () => "must be one of 'category', 'parent'" })
      .default('category')
      .describe(
        '`category` (padrão): uma linha por categoria. `parent`: subcategorias somam na categoria-pai.',
      ),
    share: z
      .enum(['mine', 'total'], { error: () => "must be one of 'mine', 'total'" })
      .default('mine')
      .describe('`mine` (padrão): só a minha parte. `total`: o valor cheio.'),
  })
  .superRefine(({ from, to, last }, ctx) => {
    const issue = (field: string, message: string) =>
      ctx.addIssue({ code: 'custom', path: [field], message });
    if (from === undefined && to === undefined) return;
    if (last !== undefined) return issue('last', "cannot be used with 'from' and 'to'");
    if (from === undefined) return issue('from', "is required with 'to'");
    if (to === undefined) return issue('to', "is required with 'from'");
    if (from > to) return issue('to', "must not be before 'from'");
    if (monthsBetween(from, to) > MAX_CYCLES) {
      issue('to', `must be within ${MAX_CYCLES} months of 'from'`);
    }
  });

export type CompareCyclesInput = z.output<typeof CompareCyclesQuery>;

const amount = () => z.number().int();

/** Resposta de `GET {ws}/reports/cycles` (BE-161). */
export const CycleComparison = z
  .object({
    share: z.enum(['mine', 'total']),
    cycles: z
      .array(
        z.object({
          id: uuid,
          label: z.string(),
          reference_month: month,
          status: CycleStatus,
          income_cents: amount().describe('Receitas lançadas no ciclo, recebidas ou não.'),
          expense_cents: amount().describe(
            'Despesas lançadas no ciclo, pagas ou não. Estornos reduzem.',
          ),
          net_cents: amount().describe('`income_cents` − `expense_cents`.'),
        }),
      )
      .describe('Do mais antigo para o mais novo. Mês sem ciclo não aparece.'),
    categories: z
      .array(
        z.object({
          category_id: uuid.nullable().describe('`null` para lançamentos sem categoria.'),
          name: z.string(),
          color: z.string().nullable(),
          values_cents: z
            .array(amount())
            .describe('Um valor por ciclo, na ordem de `cycles`; 0 onde não houve gasto.'),
          total_cents: amount().describe('Soma de `values_cents`.'),
          average_cents: amount().describe(
            'Média por ciclo, sem contar os planejados. 0 se todos são planejados.',
          ),
        }),
      )
      .describe('Só despesas, do maior `total_cents` para o menor.'),
  })
  .meta({
    id: 'CycleComparison',
    description: 'Receitas, despesas e gastos por categoria de vários ciclos.',
    examples: [
      {
        share: 'mine',
        cycles: [
          {
            id: 'e4000000-0000-4000-8000-000000000001',
            label: 'nov-26',
            reference_month: '2026-11-01',
            status: 'closed',
            income_cents: 900000,
            expense_cents: 610000,
            net_cents: 290000,
          },
          {
            id: 'e4000000-0000-4000-8000-000000000002',
            label: 'dez-26',
            reference_month: '2026-12-01',
            status: 'open',
            income_cents: 900000,
            expense_cents: 700000,
            net_cents: 200000,
          },
        ],
        categories: [
          {
            category_id: 'd3000000-0000-4000-8000-000000000007',
            name: 'Comer fora',
            color: '#E06666',
            values_cents: [45000, 61000],
            total_cents: 106000,
            average_cents: 53000,
          },
        ],
      },
    ],
  });

export type CycleComparisonBody = z.output<typeof CycleComparison>;
