import { z } from 'zod';
import { addDays } from '../../../lib/dates.js';
import { countDue, findDueItems } from '../../cycles/due-items.js';
import { todayForUser } from '../../settlements/repository.js';
import {
  amount,
  cursorInput,
  isoDate,
  money,
  pageFields,
  paginate,
  USER_TEXT_WARNING,
  userText,
} from '../lib/fields.js';
import { allCycles } from '../lib/resolve.js';
import { defineTool } from '../tool.js';

export const vencimentos = defineTool({
  name: 'vencimentos',
  title: 'Vencimentos',
  description:
    'O que está atrasado, vence hoje ou vence nos próximos dias e ainda falta pagar ou receber, em ' +
    'todos os ciclos não encerrados. Use para "o que vence esta semana?" e "tenho conta atrasada?". ' +
    'Só entra o que tem data de vencimento: orçamentos, reservas e valores com pessoas sem data estão ' +
    'em `resumo_do_ciclo`, que também responde quanto falta no ciclo.' +
    USER_TEXT_WARNING,
  scope: 'finance:read',
  usesPointOfView: true,
  input: z.strictObject({
    until: isoDate
      .optional()
      .describe('Último vencimento da lista (`AAAA-MM-DD`). Padrão: hoje mais 7 dias.'),
    type: z
      .enum(['expense', 'income'])
      .optional()
      .describe('Só a pagar (`expense`) ou só a receber (`income`).'),
    cursor: cursorInput,
  }),
  output: z.object({
    today: isoDate.describe('Hoje no fuso da pessoa. Use para "amanhã" e "esta semana".'),
    until: isoDate,
    overdue_count: z.int().describe('Quantos já venceram até hoje, mesmo com `until` no passado.'),
    today_count: z.int().describe('Quantos vencem hoje, mesmo com `until` no passado.'),
    total_pending_expense: amount('Falta pagar, somando a lista inteira.'),
    total_pending_income: amount('Falta receber, somando a lista inteira.'),
    items: z.array(
      z.object({
        status: z
          .enum(['overdue', 'today', 'upcoming'])
          .describe('`overdue`: atrasado. `today`: vence hoje. `upcoming`: ainda vai vencer.'),
        due_date: isoDate,
        kind: z
          .enum(['statement', 'transaction', 'receivable', 'payable'])
          .describe(
            '`statement`: fatura de cartão. `transaction`: lançamento. `receivable`: pessoa que me ' +
              'deve. `payable`: pessoa a quem devo.',
          ),
        type: z.enum(['expense', 'income']),
        pending: amount('O que ainda falta. De quem combinou um valor, só o combinado.'),
        cycle: z.string().describe('Nome do ciclo em que o item está.'),
        user_text: userText({ label: z.string() }),
      }),
    ),
    ...pageFields,
  }),
  async run(ctx, { until: wanted, type, cursor }) {
    const { tx, ws } = ctx;
    const today = await todayForUser(tx);
    const until = wanted ?? addDays(today, 7);
    // Até hoje, pelo menos: os contadores são sempre os de hoje, como em `GET {ws}/due-items`.
    const last = until > today ? until : today;
    const due = (await findDueItems(tx, [ws.id], last, { includeIncome: true })).filter(
      (item) => !type || item.type === type,
    );
    const items = due.filter((item) => item.due_date <= until);
    const pending = (of: 'expense' | 'income') =>
      money(items.filter((i) => i.type === of).reduce((sum, i) => sum + i.pending_cents, 0));
    const cycles = new Map((await allCycles(ctx)).map((cycle) => [cycle.id, cycle.label]));
    const { page, paging } = paginate(items, cursor);
    return {
      today,
      until,
      ...countDue(due, today),
      total_pending_expense: pending('expense'),
      total_pending_income: pending('income'),
      items: page.map((item) => ({
        status:
          item.due_date < today
            ? ('overdue' as const)
            : item.due_date === today
              ? ('today' as const)
              : ('upcoming' as const),
        due_date: item.due_date,
        kind: item.item_kind,
        type: item.type,
        pending: money(item.pending_cents),
        cycle: cycles.get(item.cycle_id) ?? '',
        user_text: { label: item.label },
      })),
      ...paging,
    };
  },
});
