import { z } from 'zod';
import { countSettlements, listSettlements } from '../../settlements/service.js';
import {
  amount,
  cursorInput,
  cycleInput,
  dateCursor,
  isoDate,
  money,
  PAGE_SIZE,
  pageFields,
  USER_TEXT_WARNING,
  userText,
} from '../lib/fields.js';
import { accountsById, allCycles, peopleById, pickNamed, resolveCycle } from '../lib/resolve.js';
import { defineTool } from '../tool.js';

export const acertos = defineTool({
  name: 'acertos',
  title: 'Acertos com pessoas',
  description:
    'Pagamentos entre mim e as pessoas, um por um, do mais recente para o mais antigo. Use para "quando ' +
    'a Bia me pagou?" e "quanto já paguei para o Caio?". Receitas e despesas com a pessoa, marcadas ' +
    'como pagas, também abatem o saldo, mas estão em `buscar_lancamentos` com `person`: por isso a soma ' +
    'daqui pode ser menor que o recebido em `saldos_de_pessoas`. Para quanto alguém deve, use ' +
    '`saldos_de_pessoas`.' +
    USER_TEXT_WARNING,
  scope: 'finance:read',
  usesPointOfView: true,
  input: z.strictObject({
    person: z.string().optional().describe('Só os acertos com esta pessoa, pelo nome.'),
    cycle: cycleInput.optional(),
    cursor: cursorInput,
  }),
  output: z.object({
    items: z.array(
      z.object({
        person: z.string(),
        direction: z
          .enum(['they_paid_me', 'i_paid_them'])
          .describe('`they_paid_me`: a pessoa me pagou. `i_paid_them`: eu paguei a ela.'),
        amount: amount('Quanto foi pago, sempre positivo.'),
        settled_on: isoDate.describe('Dia do pagamento.'),
        cycle: z.string().nullable(),
        account: z.string().nullable(),
        user_text: userText({ notes: z.string().nullable() }),
      }),
    ),
    ...pageFields,
  }),
  async run(ctx, input) {
    const { tx, ws } = ctx;
    const cursor = dateCursor(input.cursor);
    const people = await peopleById(ctx);
    const accounts = await accountsById(ctx);
    const cycles = new Map((await allCycles(ctx)).map((cycle) => [cycle.id, cycle.label]));
    const filters = {
      ...(input.person === undefined
        ? {}
        : { person_id: pickNamed('a pessoa', input.person, people.values()).id }),
      ...(input.cycle === undefined ? {} : { cycle_id: (await resolveCycle(ctx, input.cycle)).id }),
    };
    const found = await listSettlements(tx, ws.id, { ...filters, ...cursor, limit: PAGE_SIZE });
    return {
      items: found.items.map((s) => ({
        person: s.person_name,
        direction: s.amount_cents > 0 ? ('they_paid_me' as const) : ('i_paid_them' as const),
        amount: money(Math.abs(s.amount_cents)),
        settled_on: s.settled_on,
        cycle: cycles.get(s.cycle_id) ?? null,
        account: s.account_id ? (accounts.get(s.account_id)?.name ?? null) : null,
        user_text: { notes: s.notes },
      })),
      total_items: await countSettlements(tx, ws.id, filters),
      next_cursor: found.next_cursor,
    };
  },
});
