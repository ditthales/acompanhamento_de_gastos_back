import { z } from 'zod';
import { getCycleChecklist, getCycleSummary } from '../../cycles/service.js';
import { CycleOut, cycleOut } from '../lib/cycle.js';
import {
  amount,
  cursorInput,
  cycleInput,
  isoDate,
  Money,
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
    'O saldo projetado de um ciclo, quanto falta pagar e receber e a lista do que está em aberto: ' +
    'faturas de cartão, contas, valores com pessoas, reservas e orçamentos. Use para "vou fechar no ' +
    'azul?", "vai sobrar dinheiro?", "quanto falta pagar este mês?" e "o que vence esta semana?". Para ' +
    'dizer se sobra ou falta, a resposta é `projected_balance`.' +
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
      projected_balance: amount(
        'O resultado do ciclo, o mesmo "Saldo projetado" da tela: use este para dizer se vai sobrar ou ' +
          'faltar. Negativo: falta dinheiro. É o que falta receber menos o que falta pagar, já só com o ' +
          'combinado com cada pessoa. O que já entrou ou saiu não está nele.',
      ),
      pending_income: amount('Falta receber. De quem combinou um valor, só o combinado.'),
      pending_expense: amount('Falta pagar, já com o reservado dos orçamentos.'),
      received_income: amount('Já recebido.'),
      paid_expense: amount('Já pago.'),
      deferred_income: amount(
        'Ficou para o próximo ciclo por passar do combinado. Não foi recebido e não conta neste ciclo.',
      ),
      budget_reserved: amount('O que ainda se pode gastar dos orçamentos. Já está em falta pagar.'),
      total_income: amount(
        'Recebido mais a receber, para contexto. Não subtraia `total_expense` dele para saber o ' +
          'resultado: use `projected_balance`.',
      ),
      total_expense: amount('Pago mais a pagar, para contexto.'),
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
        amount: amount('Valor inteiro. `receivable`: tudo o que ela deve no ciclo.'),
        pending: amount('O que falta dele. `receivable`: o que se espera agora, com o combinado.'),
        agreed: Money.nullable()
          .optional()
          .describe(
            'Quanto ela combinou pagar no ciclo. `null`: nada combinado. Só em `receivable`.',
          ),
        received: amount('Quanto ela já pagou no ciclo. Só em `receivable`.').optional(),
        deferred: amount(
          'Passa do combinado e fica para o próximo ciclo; não foi recebido. Só em `receivable`.',
        ).optional(),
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
        projected_balance: money(s.projected_balance_cents),
        pending_income: money(s.pending_income_cents),
        pending_expense: money(s.pending_expense_cents),
        received_income: money(s.total_income_cents - s.pending_income_cents),
        paid_expense: money(s.total_expense_cents - s.pending_expense_cents),
        deferred_income: money(s.deferred_income_cents),
        budget_reserved: money(s.budget_reserved_cents),
        total_income: money(s.total_income_cents),
        total_expense: money(s.total_expense_cents),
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
        ...(item.item_kind === 'receivable' && {
          agreed: item.agreed_cents === null ? null : money(item.agreed_cents),
          received: money(item.received_cents),
          deferred: money(item.deferred_cents),
        }),
        is_settled: item.is_settled,
      })),
      ...paging,
    };
  },
});
