import { z } from 'zod';
import { ApiError } from '../../../lib/errors.js';
import type { WsCtx } from '../../../plugins/workspace.js';
import type { AccountBody } from '../../accounts/schemas.js';
import { suggestCycle } from '../../cycles/service.js';
import { listCycleStatements } from '../../cycles/statements.js';
import { CycleOut, cycleOut } from '../lib/cycle.js';
import {
  amount,
  cursorInput,
  cycleInput,
  isoDate,
  money,
  pageFields,
  paginate,
} from '../lib/fields.js';
import { accountsById, pickNamed, resolveCycle } from '../lib/resolve.js';
import { defineTool } from '../tool.js';

const Purchase = z.object({
  date: isoDate,
  cycle: z.string().nullable().describe('Ciclo em que a compra é paga. `null`: ainda não criado.'),
  month: z
    .string()
    .describe('Mês em que esse ciclo começa (`AAAA-MM`), previsto se ele não existe.'),
  due_date: isoDate
    .nullable()
    .describe('Quando vence a fatura em que a compra cai. `null`: essa fatura ainda não existe.'),
});

/** Em que fatura cai uma compra, com o ciclo de `GET {ws}/cycles/suggest`. */
async function findPurchase(
  { tx, ws }: WsCtx,
  card: AccountBody,
  date: string,
): Promise<z.output<typeof Purchase>> {
  const { cycle, reference_month } = await suggestCycle(tx, ws.id, date, card.id);
  const statements = cycle ? (await listCycleStatements(tx, ws.id, cycle.id)).items : [];
  return {
    date,
    cycle: cycle?.label ?? null,
    month: reference_month.slice(0, 7),
    due_date: statements.find((s) => s.account_id === card.id)?.due_date ?? null,
  };
}

export const faturas = defineTool({
  name: 'faturas',
  title: 'Faturas dos cartões',
  description:
    'As faturas dos cartões de crédito num ciclo: quando fecham, quando vencem, de quanto são e quanto ' +
    'já foi pago. Use para "que dia fecha meu cartão?", "de quanto veio a fatura?", "já paguei o ' +
    'cartão?" e, com `card` e `purchase_date`, para "se eu comprar hoje, quando pago?". As compras de ' +
    'uma fatura estão em `buscar_lancamentos`, filtrando pelo cartão e pelo ciclo.',
  scope: 'finance:read',
  usesPointOfView: false,
  input: z.strictObject({
    cycle: cycleInput.default('atual'),
    card: z.string().optional().describe('Só este cartão, pelo nome.'),
    purchase_date: isoDate
      .optional()
      .describe('Data de uma compra (`AAAA-MM-DD`), para saber em que fatura cai. Exige `card`.'),
    cursor: cursorInput,
  }),
  output: z.object({
    cycle: CycleOut.describe('O ciclo em que estas faturas são pagas.'),
    statements: z.array(
      z.object({
        card: z.string(),
        closing_date: isoDate
          .nullable()
          .describe(
            'Dia do fechamento: o previsto, com `is_closed: false`, ou o real, com `is_closed: true`. ' +
              '`null`: o cartão não tem dia de fechamento.',
          ),
        is_closed: z
          .boolean()
          .describe(
            'A fatura fechou, e `amount` é o valor cobrado pelo banco. Não diz se foi paga.',
          ),
        due_date: isoDate.nullable(),
        amount: amount('Valor da fatura. Enquanto não fecha, é a soma dos lançamentos.'),
        projected: amount('Soma dos lançamentos.'),
        difference: amount(
          '`amount` menos `projected`: positivo indica compra não lançada, juros ou IOF.',
        ),
        paid: amount('Quanto já foi pago.'),
        pending: amount('Quanto falta pagar.'),
        status: z
          .enum(['open', 'partial', 'paid'])
          .describe('`open`: nada pago. `partial`: paga em parte. `paid`: quitada.'),
        carried_in: amount('Resto da fatura anterior, já somado em `amount`.'),
        carried_out: amount('Resto que passou para a fatura seguinte quando o ciclo fechou.'),
        transactions_count: z.int().describe('Quantos lançamentos estão nela.'),
      }),
    ),
    purchase: Purchase.optional().describe(
      'Em que fatura cai uma compra em `purchase_date`. Pode ser de outro ciclo, fora desta lista.',
    ),
    ...pageFields,
  }),
  async run(ctx, { cycle: wanted, card: cardName, purchase_date, cursor }) {
    const { tx, ws } = ctx;
    if (purchase_date !== undefined && cardName === undefined) {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        'Para usar `purchase_date`, diga também o cartão em `card`.',
      );
    }
    let card: AccountBody | undefined;
    if (cardName !== undefined) {
      const cards = [...(await accountsById(ctx)).values()].filter((a) => a.kind === 'credit_card');
      card = pickNamed('o cartão de crédito', cardName, cards);
    }
    const cycle = await resolveCycle(ctx, wanted);
    const { items } = await listCycleStatements(tx, ws.id, cycle.id);
    const { page, paging } = paginate(
      items.filter((s) => !card || s.account_id === card.id),
      cursor,
    );
    return {
      cycle: cycleOut(cycle),
      statements: page.map((s) => ({
        card: s.account_name,
        closing_date: s.closed_on ?? s.closing_date,
        is_closed: s.closed_on !== null,
        due_date: s.due_date,
        amount: money(s.amount_cents),
        projected: money(s.projected_cents),
        difference: money(s.amount_cents - s.projected_cents),
        paid: money(s.settled_amount_cents ?? 0),
        pending: money(s.pending_cents),
        status: s.status,
        carried_in: money(s.carried_in_cents),
        carried_out: money(s.carried_out_cents),
        transactions_count: s.transactions_count,
      })),
      ...(card && purchase_date && { purchase: await findPurchase(ctx, card, purchase_date) }),
      ...paging,
    };
  },
});
