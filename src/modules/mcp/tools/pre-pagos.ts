import { z } from 'zod';
import { countMovements, listMovements } from '../../prepaid/movements.js';
import { MovementKindSchema, type CardBody } from '../../prepaid/schemas.js';
import {
  amount,
  cursorInput,
  dateCursor,
  isoDate,
  Money,
  money,
  PAGE_SIZE,
  pageFields,
  paginate,
  USER_TEXT_WARNING,
  userText,
} from '../lib/fields.js';
import { allPrepaidCards, pickNamed } from '../lib/resolve.js';
import { defineTool } from '../tool.js';

export const prePagos = defineTool({
  name: 'pre_pagos',
  title: 'Cartões pré-pagos',
  description:
    'Saldo de cartões pré-pagos, como vale-refeição e vale-alimentação, e a próxima recarga. Use para ' +
    '"quanto tenho no vale-refeição?" e "quanto posso gastar por dia até a recarga?". Com `card`, traz ' +
    'também os gastos e as recargas dele, para "onde gastei o vale?". É só acompanhamento: estes ' +
    'valores não estão no resultado do ciclo, nas categorias, nos lançamentos nem no saldo no banco. ' +
    'Não some um com o outro, nem um cartão com outro: o saldo de um vale não paga o que é do outro.' +
    USER_TEXT_WARNING,
  scope: 'finance:read',
  usesPointOfView: false,
  input: z.strictObject({
    card: z
      .string()
      .optional()
      .describe('Só este cartão, pelo nome, com `movements`. Sem ele, todos os ativos.'),
    cursor: cursorInput,
  }),
  output: z.object({
    cards: z.array(
      z.object({
        name: z.string(),
        balance: amount(
          'Saldo de hoje. Negativo: falta registrar algo. Com `overdue_topup_on`, pode faltar registrar ' +
            'uma recarga, e o saldo de verdade ser maior.',
        ),
        per_day: Money.nullable().describe(
          'Quanto dá por dia, de hoje até a véspera da próxima recarga. `null`: sem recarga cadastrada, ' +
            'com recarga atrasada ou sem saldo.',
        ),
        next_topup_on: isoDate.nullable().describe('Próxima recarga prevista.'),
        overdue_topup_on: isoDate
          .nullable()
          .describe('Recarga que já devia ter caído e não foi registrada. `null`: em dia.'),
        topup: Money.nullable().describe(
          'Valor da recarga mensal. `null`: sem recarga cadastrada.',
        ),
        last_checked_on: isoDate
          .nullable()
          .describe('Última vez que a pessoa conferiu o saldo com o do cartão.'),
        is_archived: z.boolean(),
      }),
    ),
    movements: z
      .array(
        z.object({
          type: MovementKindSchema,
          amount: amount(
            'Positivo em `spend` e `topup`. Em `adjustment` e `opening`, com sinal: negativo diminuiu o ' +
              'saldo.',
          ),
          occurred_on: isoDate,
          user_text: userText({ description: z.string().nullable() }),
        }),
      )
      .optional()
      .describe(
        'Do mais recente para o mais antigo. Só com `card`, e aí `total_items` e `next_cursor` são ' +
          'deles.',
      ),
    ...pageFields,
  }),
  async run(ctx, { card, cursor }) {
    const { tx, ws } = ctx;
    const cards = await allPrepaidCards(ctx);
    if (card === undefined) {
      const active = cards.filter((c) => c.archived_at === null);
      const { page, paging } = paginate(active, cursor);
      return { cards: page.map(toCardOut), ...paging };
    }
    const wanted = pickNamed('o cartão pré-pago', card, cards);
    const found = await listMovements(tx, ws.id, wanted.id, {
      ...dateCursor(cursor),
      limit: PAGE_SIZE,
    });
    return {
      cards: [toCardOut(wanted)],
      movements: found.items.map((m) => ({
        type: m.kind,
        amount: money(m.kind === 'spend' ? -m.amount_cents : m.amount_cents),
        occurred_on: m.occurred_on,
        user_text: { description: m.description },
      })),
      total_items: await countMovements(tx, ws.id, wanted.id),
      next_cursor: found.next_cursor,
    };
  },
});

function toCardOut(c: CardBody) {
  return {
    name: c.name,
    balance: money(c.balance_cents),
    per_day: c.per_day_cents === null ? null : money(c.per_day_cents),
    next_topup_on: c.next_topup_on,
    overdue_topup_on: c.overdue_topup_on,
    topup: c.topup_cents === null ? null : money(c.topup_cents),
    last_checked_on: c.last_checked_on,
    is_archived: c.archived_at !== null,
  };
}
