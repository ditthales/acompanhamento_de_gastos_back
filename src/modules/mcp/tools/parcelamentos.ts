import { z } from 'zod';
import { getByAccount, getProjection, listPlans } from '../../installments/service.js';
import {
  amount,
  cursorInput,
  money,
  monthInput,
  pageFields,
  paginate,
  toMonth,
  USER_TEXT_WARNING,
  userText,
} from '../lib/fields.js';
import { accountsById, pickNamed } from '../lib/resolve.js';
import { ApiError } from '../../../lib/errors.js';
import { defineTool } from '../tool.js';

export const parcelamentos = defineTool({
  name: 'parcelamentos',
  title: 'Parcelamentos',
  description:
    'Compras parceladas e empréstimos: em que parcela estão, quanto falta e quando acabam. `view` ' +
    'escolhe a visão: `plans` (um por um, com os totais), `by_creditor` (quanto devo em cada cartão, ' +
    'loja ou pessoa) ou `projection` (quanto de parcela cai em cada mês daqui para frente). Use para ' +
    '"quanto ainda devo de parcelas?" e "quando termino de pagar?".' +
    USER_TEXT_WARNING,
  scope: 'finance:read',
  usesPointOfView: true,
  input: z.strictObject({
    view: z.enum(['plans', 'by_creditor', 'projection']).default('plans'),
    type: z
      .enum(['expense', 'income'])
      .default('expense')
      .describe('`expense`: o que eu pago. `income`: o que me pagam. Só em `plans`.'),
    state: z
      .enum(['active', 'not_started', 'finished', 'cancelled', 'all'])
      .default('active')
      .describe('Situação no mês. Só em `plans`.'),
    account: z.string().optional().describe('Só desta conta ou cartão, pelo nome. Só em `plans`.'),
    month: monthInput
      .optional()
      .describe('Mês da foto ou o primeiro da projeção (`2026-12`). Padrão: o do ciclo atual.'),
    months: z.int().min(1).max(50).default(12).describe('Quantos meses. Só em `projection`.'),
    cursor: cursorInput,
  }),
  output: z.object({
    view: z.enum(['plans', 'by_creditor', 'projection']),
    month: z.string().describe('Mês usado (`AAAA-MM`).'),
    totals: z
      .object({
        monthly: amount('Parcelas do mês, valor cheio.'),
        my_monthly: amount('Parcelas do mês, minha parte.'),
        outstanding: amount('Falta depois das parcelas do mês, valor cheio.'),
        my_outstanding: amount('Falta depois das parcelas do mês, minha parte.'),
      })
      .optional()
      .describe('Dos parcelamentos ativos no mês, seja qual for `state`. Só em `plans`.'),
    plans: z
      .array(
        z.object({
          user_text: userText({ description: z.string() }),
          creditor: z.string().nullable().describe('Conta, cartão ou pessoa.'),
          state: z.enum(['active', 'not_started', 'finished', 'cancelled']),
          current_installment: z.string().nullable().describe('`3 de 12`: a do mês.'),
          remaining_installments: z.int().describe('Quantas faltam depois da atual.'),
          installment: amount('Valor de cada parcela.'),
          my_installment: amount('A minha parte da parcela.'),
          outstanding: amount('Falta depois da parcela atual.'),
          my_outstanding: amount('A minha parte do que falta.'),
          first_month: z.string(),
          last_month: z.string().describe('Mês da última parcela.'),
        }),
      )
      .optional(),
    creditors: z
      .array(
        z.object({
          name: z.string().nullable(),
          plans_count: z.int(),
          monthly: amount('Parcelas do mês.'),
          outstanding: amount('Falta depois das parcelas do mês.'),
          my_outstanding: amount('A minha parte do que falta.'),
        }),
      )
      .optional(),
    projection: z
      .array(
        z.object({
          month: z.string(),
          total: amount('Parcelas do mês, valor cheio.'),
          mine: amount('Parcelas do mês, minha parte.'),
          ending_count: z.int().describe('Quantos parcelamentos terminam neste mês.'),
          ending: amount('Quanto as parcelas diminuem no mês seguinte.'),
        }),
      )
      .optional(),
    ...pageFields,
  }),
  async run(ctx, input) {
    const { tx, ws } = ctx;
    const { view, cursor } = input;
    const month = input.month === undefined ? {} : { month: toMonth(input.month) };
    const short = (date: string) => date.slice(0, 7);

    if (view !== 'plans' && input.account !== undefined) {
      throw new ApiError(400, 'VALIDATION_ERROR', '`account` só vale com `view: "plans"`.');
    }
    if (view === 'projection') {
      const { from, items } = await getProjection(tx, ws.id, {
        months: input.months,
        ...(month.month ? { from: month.month } : {}),
      });
      const { page, paging } = paginate(items, cursor);
      return {
        view,
        month: short(from),
        projection: page.map((m) => ({
          month: short(m.month),
          total: money(m.total_cents),
          mine: money(m.my_cents),
          ending_count: m.ending_count,
          ending: money(m.ending_cents),
        })),
        ...paging,
      };
    }
    if (view === 'by_creditor') {
      const { reference_month, items } = await getByAccount(tx, ws.id, month);
      const { page, paging } = paginate(items, cursor);
      return {
        view,
        month: short(reference_month),
        creditors: page.map((c) => ({
          name: c.account_name ?? c.person_name,
          plans_count: c.plans_count,
          monthly: money(c.monthly_cents),
          outstanding: money(c.outstanding_cents),
          my_outstanding: money(c.my_outstanding_cents),
        })),
        ...paging,
      };
    }

    const account =
      input.account === undefined
        ? undefined
        : pickNamed('a conta', input.account, (await accountsById(ctx)).values());
    const { reference_month, items, totals } = await listPlans(tx, ws.id, {
      ...month,
      type: input.type,
      state: input.state,
      ...(account ? { account_id: account.id } : {}),
    });
    const { page, paging } = paginate(items, cursor);
    return {
      view,
      month: short(reference_month),
      totals: {
        monthly: money(totals.monthly_cents),
        my_monthly: money(totals.my_monthly_cents),
        outstanding: money(totals.outstanding_cents),
        my_outstanding: money(totals.my_outstanding_cents),
      },
      plans: page.map((p) => ({
        user_text: { description: p.description },
        creditor: p.account_name ?? p.counterparty_person_name,
        state: p.status.state,
        current_installment:
          p.status.current_number === null
            ? null
            : `${p.status.current_number} de ${p.installments_count}`,
        remaining_installments: p.status.remaining,
        installment: money(p.installment_amount_cents),
        my_installment: money(p.status.my_installment_cents),
        outstanding: money(p.status.outstanding_cents),
        my_outstanding: money(p.status.my_outstanding_cents),
        first_month: short(p.first_reference_month),
        last_month: short(p.last_reference_month),
      })),
      ...paging,
    };
  },
});
