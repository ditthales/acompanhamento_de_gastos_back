import { z } from 'zod';
import { getCycleChecklist, getCycleSummary } from '../../cycles/service.js';
import { CycleOut, cycleOut } from '../lib/cycle.js';
import {
  amount,
  cursorInput,
  cycleInput,
  isoDate,
  money,
  pageFields,
  paginate,
  USER_TEXT_WARNING,
  userText,
} from '../lib/fields.js';
import { resolveCycle } from '../lib/resolve.js';
import { defineTool } from '../tool.js';

export const resumoDoCiclo = defineTool({
  name: 'resumo_do_ciclo',
  title: 'Resumo do ciclo',
  description:
    'Quanto falta pagar, quanto falta receber, os totais e o saldo projetado de um ciclo, com a lista ' +
    'do que está em aberto: faturas de cartão, contas, valores com pessoas, reservas e orçamentos. Use ' +
    'para "quanto falta pagar este mês?", "o que vence esta semana?" e "vai sobrar dinheiro?".' +
    USER_TEXT_WARNING,
  scope: 'finance:read',
  input: z.strictObject({
    cycle: cycleInput.default('atual'),
    items: z
      .enum(['pending', 'all'])
      .default('pending')
      .describe('`pending`: só o que falta pagar ou receber. `all`: também o que já foi.'),
    type: z
      .enum(['expense', 'income'])
      .optional()
      .describe('Só a pagar (`expense`) ou só a receber (`income`) na lista.'),
    cursor: cursorInput,
  }),
  output: z.object({
    cycle: CycleOut,
    summary: z.object({
      pending_income: amount('Falta receber.'),
      pending_expense: amount('Falta pagar, já com o reservado dos orçamentos.'),
      projected_balance: amount('Falta receber menos falta pagar.'),
      total_income: amount('Todas as receitas do ciclo, recebidas ou não.'),
      total_expense: amount('Todas as despesas do ciclo, pagas ou não.'),
      budget_reserved: amount('O que ainda se pode gastar dos orçamentos. Já está nas despesas.'),
      pending_count: z.int(),
      items_count: z.int(),
    }),
    items: z.array(
      z.object({
        type: z.enum(['expense', 'income']),
        kind: z
          .string()
          .describe(
            '`statement`: fatura de cartão. `transaction`: lançamento. `receivable`: pessoa que me ' +
              'deve. `payable`: pessoa a quem devo. `budget`: orçamento. `goal_*`: reserva.',
          ),
        user_text: userText({ label: z.string() }),
        due_date: isoDate.nullable(),
        amount: amount('Valor inteiro.'),
        pending: amount('O que falta dele.'),
        is_settled: z.boolean(),
      }),
    ),
    ...pageFields,
  }),
  async run(ctx, { cycle: wanted, items, type, cursor }) {
    const { tx, ws } = ctx;
    const cycle = await resolveCycle(ctx, wanted);
    const s = await getCycleSummary(tx, ws.id, cycle.id);
    const checklist = await getCycleChecklist(tx, ws.id, cycle.id, {
      pending_only: items === 'pending',
      ...(type ? { type } : {}),
    });
    const { page, paging } = paginate([...checklist.expenses, ...checklist.incomes], cursor);
    return {
      cycle: cycleOut(cycle),
      summary: {
        pending_income: money(s.pending_income_cents),
        pending_expense: money(s.pending_expense_cents),
        projected_balance: money(s.projected_balance_cents),
        total_income: money(s.total_income_cents),
        total_expense: money(s.total_expense_cents),
        budget_reserved: money(s.budget_reserved_cents),
        pending_count: s.pending_count,
        items_count: s.items_count,
      },
      items: page.map((item) => ({
        type: item.type,
        kind: item.item_kind,
        user_text: { label: item.label },
        due_date: item.due_date,
        amount: money(item.amount_cents),
        pending: money(item.pending_cents),
        is_settled: item.is_settled,
      })),
      ...paging,
    };
  },
});
