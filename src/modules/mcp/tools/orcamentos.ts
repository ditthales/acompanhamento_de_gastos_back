import { z } from 'zod';
import { getCycleBudgets } from '../../budgets/service.js';
import { CycleOut, cycleOut } from '../lib/cycle.js';
import { amount, cursorInput, cycleInput, money, pageFields, paginate } from '../lib/fields.js';
import { categoriesById, resolveCycle } from '../lib/resolve.js';
import { defineTool } from '../tool.js';

const usage = {
  limit: amount('Limite no ciclo.'),
  spent: amount('A minha parte do que já foi gasto.'),
  remaining: amount('Quanto ainda pode gastar. Negativo: passou do limite.'),
};

const toUsage = (row: { limit_cents: number; spent_cents: number; remaining_cents: number }) => ({
  limit: money(row.limit_cents),
  spent: money(row.spent_cents),
  remaining: money(row.remaining_cents),
});

export const orcamentos = defineTool({
  name: 'orcamentos',
  title: 'Orçamentos',
  description:
    'Os limites de gasto num ciclo, por categoria e o geral: quanto já foi usado, quanto resta e quais estouraram. ' +
    'Use para "quanto ainda posso gastar com restaurante?" e "passei de algum orçamento?". Só traz ' +
    'o que tem limite. O geral (`is_general`) conta os gastos avulsos do ciclo, sem recorrentes, sem ' +
    'parcelas e sem o que já tem orçamento próprio.',
  scope: 'finance:read',
  usesPointOfView: true,
  input: z.strictObject({ cycle: cycleInput.default('atual'), cursor: cursorInput }),
  output: z.object({
    cycle: CycleOut,
    totals: z.object(usage),
    budgets: z.array(
      z.object({
        category: z.string().describe('No orçamento geral, "Gastos gerais".'),
        is_general: z.boolean(),
        ...usage,
        percent: z.number().describe('Gasto dividido pelo limite: 1 é o limite inteiro.'),
        status: z
          .enum(['ok', 'near', 'over'])
          .describe('`over`: passou do limite. `near`: perto dele.'),
        is_closed: z.boolean().describe('Encerrado neste ciclo antes de usar tudo.'),
      }),
    ),
    ...pageFields,
  }),
  async run(ctx, { cycle: wanted, cursor }) {
    const cycle = await resolveCycle(ctx, wanted);
    const { items, totals } = await getCycleBudgets(ctx.tx, ctx.ws.id, cycle.id);
    const categories = await categoriesById(ctx);
    const { page, paging } = paginate(items, cursor);
    return {
      cycle: cycleOut(cycle),
      totals: toUsage(totals),
      budgets: page.map((b) => ({
        category: (b.category_id && categories.get(b.category_id)?.path) ?? b.name,
        is_general: b.category_id === null,
        ...toUsage(b),
        percent: b.percent,
        status: b.status,
        is_closed: b.is_closed,
      })),
      ...paging,
    };
  },
});
