import { z } from 'zod';
import type { WsCtx } from '../../../plugins/workspace.js';
import type { RecurringTemplateBody } from '../../recurring/schemas.js';
import { listTemplates } from '../../recurring/service.js';
import { listSplitRules } from '../../split-rules/service.js';
import { computeShares } from '../../split-rules/shares.js';
import {
  amount,
  cursorInput,
  money,
  pageFields,
  paginate,
  USER_TEXT_WARNING,
  userText,
} from '../lib/fields.js';
import { accountsById, categoriesById, peopleById } from '../lib/resolve.js';
import { defineTool } from '../tool.js';

export const recorrentes = defineTool({
  name: 'recorrentes',
  title: 'Recorrentes',
  description:
    'O que se repete todo ciclo: salário, aluguel, assinaturas. Use para "quais são minhas contas ' +
    'fixas?", "quanto pago por mês de assinaturas?" e "até quando vai esse recorrente?". O valor é o do ' +
    'cadastro: num ciclo específico ele pode ter sido ajustado, e o de lá está em `resumo_do_ciclo` ou ' +
    '`buscar_lancamentos`. Compras parceladas não estão aqui, e sim em `parcelamentos`.' +
    USER_TEXT_WARNING,
  scope: 'finance:read',
  usesPointOfView: true,
  input: z.strictObject({
    type: z
      .enum(['expense', 'income'])
      .optional()
      .describe('Só despesas ou só receitas na lista. Não muda `totals`.'),
    include_archived: z.boolean().default(false).describe('Inclui os arquivados.'),
    cursor: cursorInput,
  }),
  output: z.object({
    totals: z
      .object({
        income: amount('Receitas recorrentes por mês.'),
        expense: amount('Despesas recorrentes por mês, valor cheio, com a parte dos outros.'),
      })
      .describe('Soma de todos os ativos agora, seja qual for o filtro.'),
    items: z.array(
      z.object({
        type: z.enum(['expense', 'income']),
        user_text: userText({ description: z.string() }),
        amount: amount('Valor cheio de cada ciclo.'),
        my_amount: amount('A minha parte.'),
        account: z.string().nullable(),
        category: z.string().nullable(),
        counterparty: z.string().nullable().describe('Quem me paga, ou para quem eu pago.'),
        split_rule: z.string().nullable().describe('Regra de divisão, se usa uma.'),
        shares: z
          .array(z.object({ person: z.string(), amount: amount('A parte dela.') }))
          .describe('Com quem é dividido.'),
        day_of_month: z.int().nullable().describe('Dia do vencimento, se houver.'),
        first_month: z.string().describe('Primeiro mês (`AAAA-MM`).'),
        last_month: z.string().nullable().describe('Último mês. `null`: sem fim.'),
        is_active_now: z
          .boolean()
          .describe('Vale no mês do ciclo atual. `false`: não começou, já terminou ou arquivado.'),
        is_archived: z.boolean(),
      }),
    ),
    ...pageFields,
  }),
  async run(ctx, { cursor, ...filters }) {
    const { tx, ws } = ctx;
    const { items, totals } = await listTemplates(tx, ws.id, filters);
    const accounts = await accountsById(ctx);
    const categories = await categoriesById(ctx);
    const people = await peopleById(ctx);
    const rules = await listSplitRules(tx, ws.id, { include_archived: true });
    const ruleNames = new Map(rules.items.map((rule) => [rule.id, rule.name]));
    const personName = (id: string) => people.get(id)?.name ?? '';

    const { page, paging } = paginate(items, cursor);
    const out = [];
    for (const t of page) {
      const shares = await sharesOf(ctx, t);
      const others = shares.reduce((sum, share) => sum + share.amount_cents, 0);
      out.push({
        type: t.type,
        user_text: { description: t.description },
        amount: money(t.amount_cents),
        my_amount: money(t.amount_cents - others),
        account: t.account_id ? (accounts.get(t.account_id)?.name ?? null) : null,
        category: t.category_id ? (categories.get(t.category_id)?.path ?? null) : null,
        counterparty: t.counterparty_person_id ? personName(t.counterparty_person_id) : null,
        split_rule: t.split_rule_id ? (ruleNames.get(t.split_rule_id) ?? null) : null,
        shares: shares.map((share) => ({
          person: personName(share.person_id),
          amount: money(share.amount_cents),
        })),
        day_of_month: t.day_of_month,
        first_month: t.starts_on_month.slice(0, 7),
        last_month: t.ends_on_month?.slice(0, 7) ?? null,
        is_active_now: t.is_active_now,
        is_archived: t.archived_at !== null,
      });
    }
    return {
      totals: { income: money(totals.income_cents), expense: money(totals.expense_cents) },
      items: out,
      ...paging,
    };
  },
});

/** As partes dos outros, como no lançamento que o recorrente gera: pela regra ou as manuais. */
async function sharesOf({ tx, ws }: WsCtx, t: RecurringTemplateBody) {
  if (!t.split_rule_id) return t.shares;
  const { others } = await computeShares(tx, ws.id, t.amount_cents, t.split_rule_id);
  return others.map((o) => ({ person_id: o.personId, amount_cents: o.amountCents }));
}
