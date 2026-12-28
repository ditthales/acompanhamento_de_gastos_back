import { z } from 'zod';
import { ApiError } from '../../../lib/errors.js';
import { CompareCyclesQuery } from '../../reports/schemas.js';
import { compareCycles } from '../../reports/service.js';
import { getCategoryTotals } from '../../cycles/service.js';
import {
  amount,
  cursorInput,
  cycleInput,
  money,
  monthInput,
  pageFields,
  paginate,
  toMonth,
} from '../lib/fields.js';
import { resolveCycle } from '../lib/resolve.js';
import { defineTool } from '../tool.js';

export const gastosPorCategoria = defineTool({
  name: 'gastos_por_categoria',
  title: 'Gastos por categoria',
  description:
    'Quanto foi gasto em cada categoria, num ciclo ou comparando vários lado a lado, com a média. Use ' +
    'para "com o que mais gasto?", "gastei mais com mercado que no mês passado?" e "como evoluíram os ' +
    'gastos nos últimos 6 meses?" e "por que o total por categoria é diferente do total do ciclo?" ' +
    '(a resposta está em `reconciliation`). Um ciclo: `cycle`. Vários: `last_cycles`, ou `from_month` com ' +
    '`to_month`. Por padrão conta só a minha parte dos gastos divididos.',
  scope: 'finance:read',
  usesPointOfView: true,
  input: z.strictObject({
    cycle: cycleInput.optional().describe('Um ciclo só: nome, mês, id ou `atual` (padrão).'),
    last_cycles: z
      .int()
      .min(1)
      .max(24)
      .optional()
      .describe('Compara os últimos N ciclos já começados, contando o atual.'),
    from_month: monthInput.optional().describe('Compara a partir deste mês (`2026-07`).'),
    to_month: monthInput.optional().describe('Até este mês. Junto com `from_month`.'),
    group_by: z
      .enum(['category', 'parent'])
      .default('category')
      .describe('`parent` soma as subcategorias na categoria principal.'),
    share: z
      .enum(['mine', 'total'])
      .default('mine')
      .describe('`mine`: só a minha parte. `total`: o valor cheio, com a parte dos outros.'),
    cursor: cursorInput,
  }),
  output: z.object({
    share: z.enum(['mine', 'total']),
    cycles: z
      .array(
        z.object({
          name: z.string(),
          expense: amount('Total gasto no ciclo.'),
          income: amount('Total de receitas. Só ao comparar ciclos.').optional(),
        }),
      )
      .describe('Do mais antigo para o mais novo.'),
    categories: z
      .array(
        z.object({
          name: z.string(),
          total: amount('Soma nos ciclos pedidos.'),
          percent: z
            .number()
            .optional()
            .describe('Fração do total, de 0 a 1. Só ao pedir um ciclo.'),
          per_cycle: z
            .array(amount('Gasto em cada ciclo.'))
            .optional()
            .describe('Na ordem de `cycles`. Só ao comparar ciclos.'),
          average: amount('Média por ciclo. Só ao comparar ciclos.').optional(),
        }),
      )
      .describe('Da que mais gastou para a que menos gastou.'),
    reconciliation: z
      .object({
        expenses: amount('Despesas lançadas no ciclo, com a parte dos outros.'),
        people: amount(
          'Acerto com pessoas. Negativo: o que alguém me deve abate o que pago a ela. Positivo: por ' +
            'exemplo, um saldo que veio de um ciclo anterior.',
        ),
        statement_carried_in: amount('Resto de fatura que veio de um ciclo anterior.'),
        statement_adjustments: amount(
          'Valor cobrado pelo banco menos os lançamentos, nas faturas fechadas.',
        ),
        goal_contributions: amount('Guardado nas reservas.'),
        budget_reserved: amount('O que ainda se pode gastar dos orçamentos.'),
        total_expense: amount('O `total_expense` de `resumo_do_ciclo`.'),
      })
      .optional()
      .describe(
        'Por que o total por categoria é diferente do `total_expense` de `resumo_do_ciclo`: a soma dos ' +
          'seis primeiros campos dá `total_expense`. Não é erro. Sempre pelo valor cheio: com ' +
          '`share: "mine"`, `expenses` não é a soma das categorias listadas, porque inclui a parte ' +
          'dos outros. Só ao pedir um ciclo.',
      ),
    ...pageFields,
  }),
  async run(ctx, input) {
    const { tx, ws } = ctx;
    const { cycle: wanted, last_cycles: last, from_month: from, to_month: to } = input;
    const { group_by, share, cursor } = input;
    const comparing = last !== undefined || from !== undefined || to !== undefined;

    if (!comparing) {
      const cycle = await resolveCycle(ctx, wanted ?? 'atual');
      const totals = await getCategoryTotals(tx, ws.id, cycle.id, { group_by, share });
      const { page, paging } = paginate(totals.items, cursor);
      const parts = totals.reconciliation;
      return {
        share,
        cycles: [{ name: cycle.label, expense: money(totals.total_cents) }],
        categories: page.map((c) => ({
          name: c.name,
          total: money(share === 'mine' ? c.my_amount_cents : c.amount_cents),
          percent: c.percent,
        })),
        reconciliation: {
          expenses: money(parts.expenses_cents),
          people: money(parts.people_cents),
          statement_carried_in: money(parts.statement_carried_in_cents),
          statement_adjustments: money(parts.statement_adjustments_cents),
          goal_contributions: money(parts.goal_contributions_cents),
          budget_reserved: money(parts.budget_reserved_cents),
          total_expense: money(parts.total_expense_cents),
        },
        ...paging,
      };
    }

    // As regras de período são as do relatório; aqui só o erro muda, para o agente se corrigir.
    const query = CompareCyclesQuery.safeParse({
      group_by,
      share,
      ...(last === undefined ? {} : { last }),
      ...(from === undefined ? {} : { from: toMonth(from) }),
      ...(to === undefined ? {} : { to: toMonth(to) }),
    });
    if (wanted !== undefined || !query.success) {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        'Escolha um só: `cycle` para um ciclo; `last_cycles`; ou `from_month` com `to_month`, em ' +
          'ordem e com no máximo 24 meses.',
      );
    }
    const report = await compareCycles(tx, ws.id, query.data);
    const { page, paging } = paginate(report.categories, cursor);
    return {
      share,
      cycles: report.cycles.map((c) => ({
        name: c.label,
        expense: money(c.expense_cents),
        income: money(c.income_cents),
      })),
      categories: page.map((c) => ({
        name: c.name,
        total: money(c.total_cents),
        per_cycle: c.values_cents.map(money),
        average: money(c.average_cents),
      })),
      ...paging,
    };
  },
});
