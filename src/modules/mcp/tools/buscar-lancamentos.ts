import { z } from 'zod';
import { decodeCursor } from '../../../lib/cursor.js';
import { listTransactions } from '../../transactions/service.js';
import {
  amount,
  cursorInput,
  cycleInput,
  invalidCursor,
  isoDate,
  money,
  PAGE_SIZE,
  pageFields,
  USER_TEXT_WARNING,
  userText,
} from '../lib/fields.js';
import {
  accountsById,
  allCycles,
  categoriesById,
  normalize,
  peopleById,
  pickCategory,
  pickNamed,
  resolveCycle,
} from '../lib/resolve.js';
import { defineTool } from '../tool.js';

export const buscarLancamentos = defineTool({
  name: 'buscar_lancamentos',
  title: 'Buscar lançamentos',
  description:
    'Procura compras, contas e receitas em todo o histórico, por texto, ciclo, datas, categoria, conta ' +
    'ou pessoa, e devolve os totais do filtro inteiro. Use para "quando comprei X?", "quanto gastei no ' +
    'mercado Y?" e "o que foi esse gasto?". Sem `cycle`, procura em todos os ciclos. Os mais recentes ' +
    'vêm primeiro.' +
    USER_TEXT_WARNING,
  scope: 'finance:read',
  input: z.strictObject({
    text: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .optional()
      .describe('Pedaço da descrição, sem diferenciar acentos nem maiúsculas.'),
    cycle: cycleInput.optional(),
    category: z
      .string()
      .optional()
      .describe('Nome ou código. Inclui as subcategorias. `sem categoria` traz os sem nenhuma.'),
    account: z.string().optional().describe('Nome da conta ou cartão, ou `sem conta`.'),
    person: z.string().optional().describe('Só o que envolve esta pessoa, pelo nome.'),
    type: z.enum(['expense', 'income']).optional().describe('Só despesas ou só receitas.'),
    from: isoDate.optional().describe('Data da compra a partir deste dia.'),
    to: isoDate.optional().describe('Data da compra até este dia.'),
    pending_only: z.boolean().default(false).describe('Só o que ainda não foi pago ou recebido.'),
    cursor: cursorInput,
  }),
  output: z.object({
    filters: z
      .object({
        cycle: z.string().optional(),
        category: z.string().optional(),
        account: z.string().optional(),
        person: z.string().optional(),
      })
      .describe('O que cada nome pedido encontrou. Confira se é o que a pessoa quis dizer.'),
    totals: z
      .object({
        expense: amount('Despesas, valor cheio.'),
        income: amount('Receitas, valor cheio.'),
        my_expense: amount('Despesas, só a minha parte.'),
        my_income: amount('Receitas, só a minha parte.'),
      })
      .describe('Do filtro inteiro, não só dos itens desta resposta.'),
    items: z.array(
      z.object({
        id: z.string(),
        type: z.enum(['expense', 'income']),
        user_text: userText({ description: z.string(), notes: z.string().nullable() }),
        amount: amount('Valor cheio. Despesa negativa é estorno.'),
        my_amount: amount('A minha parte.'),
        occurred_on: isoDate,
        due_date: isoDate.nullable(),
        is_settled: z.boolean().describe('Já pago ou recebido.'),
        cycle: z.string().nullable(),
        category: z.string().nullable(),
        account: z.string().nullable(),
        paid_by: z.string().nullable().describe('Outra pessoa que pagou por mim. `null`: eu.'),
        counterparty: z.string().nullable().describe('Quem me paga, ou para quem eu pago.'),
        shares: z
          .array(z.object({ person: z.string(), amount: amount('A parte dela.') }))
          .describe('Com quem foi dividido.'),
        installment: z.string().nullable().describe('`3 de 12`, se for parcela.'),
        is_recurring: z.boolean().describe('Veio de um recorrente (`recorrentes`).'),
      }),
    ),
    ...pageFields,
  }),
  async run(ctx, input) {
    const { tx, ws } = ctx;
    if (input.cursor !== undefined) {
      try {
        decodeCursor(input.cursor);
      } catch {
        throw invalidCursor();
      }
    }
    const categories = await categoriesById(ctx);
    const accounts = await accountsById(ctx);
    const people = await peopleById(ctx);
    const cycles = new Map((await allCycles(ctx)).map((cycle) => [cycle.id, cycle.label]));

    const isNone = (value: string | undefined, none: string) =>
      value !== undefined && normalize(value) === none;
    const cycle = input.cycle === undefined ? undefined : await resolveCycle(ctx, input.cycle);
    const category = isNone(input.category, 'sem categoria')
      ? { id: 'none' as const, label: 'sem categoria' }
      : input.category === undefined
        ? undefined
        : pickCategory(categories, input.category);
    const account = isNone(input.account, 'sem conta')
      ? { id: 'none' as const, name: 'sem conta' }
      : input.account === undefined
        ? undefined
        : pickNamed('a conta', input.account, accounts.values());
    const person =
      input.person === undefined ? undefined : pickNamed('a pessoa', input.person, people.values());

    const found = await listTransactions(tx, ws.id, {
      limit: PAGE_SIZE,
      pending_only: input.pending_only,
      ...(input.text === undefined ? {} : { q: input.text }),
      ...(cycle ? { cycle_id: cycle.id } : {}),
      ...(category ? { category_id: [category.id] } : {}),
      ...(account ? { account_id: [account.id] } : {}),
      ...(person ? { person_id: person.id } : {}),
      ...(input.type ? { type: input.type } : {}),
      ...(input.from === undefined ? {} : { from: input.from }),
      ...(input.to === undefined ? {} : { to: input.to }),
      ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
    });

    const personName = (id: string | null) => (id ? (people.get(id)?.name ?? null) : null);
    return {
      filters: {
        ...(cycle ? { cycle: cycle.label } : {}),
        ...(category ? { category: category.label } : {}),
        ...(account ? { account: account.name } : {}),
        ...(person ? { person: person.name } : {}),
      },
      totals: {
        expense: money(found.totals.expense_cents),
        income: money(found.totals.income_cents),
        my_expense: money(found.totals.my_expense_cents),
        my_income: money(found.totals.my_income_cents),
      },
      items: found.items.map((t) => ({
        id: t.id,
        type: t.type,
        user_text: { description: t.description, notes: t.notes },
        amount: money(t.amount_cents),
        my_amount: money(t.my_amount_cents),
        occurred_on: t.occurred_on,
        due_date: t.due_date,
        is_settled: t.is_settled,
        cycle: cycles.get(t.cycle_id) ?? null,
        category: t.category_id ? (categories.get(t.category_id)?.path ?? null) : null,
        account: t.account_id ? (accounts.get(t.account_id)?.name ?? null) : null,
        paid_by: personName(t.paid_by_person_id),
        counterparty: personName(t.counterparty_person_id),
        shares: t.shares.map((share) => ({
          person: personName(share.person_id) ?? '',
          amount: money(share.amount_cents),
        })),
        installment:
          t.installment_number !== null && t.installments_count !== null
            ? `${t.installment_number} de ${t.installments_count}`
            : null,
        is_recurring: t.recurring_template_id !== null,
      })),
      total_items: found.totals.count,
      next_cursor: found.next_cursor,
    };
  },
});
