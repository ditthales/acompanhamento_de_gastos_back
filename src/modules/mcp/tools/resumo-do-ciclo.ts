import { z } from 'zod';
import { getCycleChecklist, getCycleSummary } from '../../cycles/service.js';
import { CycleOut, cycleOut, outlookFields, outlookOut } from '../lib/cycle.js';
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
    'azul?", "vai sobrar dinheiro?" e "quanto falta pagar este mês?". Para dizer se sobra ou falta, a ' +
    'resposta é `projected_balance`. Para o que está atrasado ou vence nos próximos dias, use ' +
    '`vencimentos`; para comparar os próximos ciclos, `previsao_dos_ciclos`.' +
    USER_TEXT_WARNING,
  scope: 'finance:read',
  usesPointOfView: true,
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
      ...outlookFields,
      received_income: amount('Já recebido.'),
      paid_expense: amount('Já pago.'),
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
        statement_status: z
          .enum(['open', 'partial', 'paid'])
          .optional()
          .describe(
            '`open`: nada pago. `partial`: paga em parte, falta `pending`. `paid`: quitada. Só em ' +
              '`statement`.',
          ),
        carried_in: amount(
          'Resto da fatura anterior, já somado em `amount`. Só em `statement`.',
        ).optional(),
        carried_out: amount(
          'Resto que passou para a fatura seguinte quando o ciclo fechou. Só em `statement`.',
        ).optional(),
        closed_on: isoDate
          .nullable()
          .optional()
          .describe(
            'Dia em que a fatura fechou de verdade; `amount` é então o valor cobrado pelo banco. ' +
              '`null`: ainda é a soma dos lançamentos. Só em `statement`.',
          ),
        difference: amount(
          'Valor cobrado menos a soma dos lançamentos, numa fatura fechada: positivo indica compra ' +
            'não lançada, juros ou IOF. Já está em `amount`. Só em `statement`.',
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
        ...outlookOut(s),
        received_income: money(s.total_income_cents - s.pending_income_cents),
        paid_expense: money(s.total_expense_cents - s.pending_expense_cents),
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
        ...(item.item_kind === 'statement' && {
          statement_status: item.status,
          carried_in: money(item.carried_in_cents),
          carried_out: money(item.carried_out_cents),
          closed_on: item.closed_on,
          difference: money(item.amount_cents - item.projected_cents),
        }),
        is_settled: item.is_settled,
      })),
      ...paging,
    };
  },
});
