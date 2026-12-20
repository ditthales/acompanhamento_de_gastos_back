// Schemas Zod de entrada e saída: fonte única para validação, tipos e OpenAPI.
import { z } from 'zod';
import { boolQuery, date, multi, uuid } from '../../lib/schemas.js';

const int = z.number().int();
const timestamp = z.iso.datetime({ offset: true });

/** Parte de outra pessoa num lançamento (BE-070). A minha é `my_amount_cents`. */
export const Share = z
  .object({
    person_id: uuid,
    person_name: z.string(),
    amount_cents: int.describe('Parte da pessoa, em centavos.'),
  })
  .meta({ id: 'Share', description: 'Parte de outra pessoa no lançamento.' });

/** Objeto Lançamento (BE-070 a BE-076). */
export const Transaction = z
  .object({
    id: uuid,
    cycle_id: uuid,
    type: z.enum(['expense', 'income']).describe('`expense` (despesa) ou `income` (receita).'),
    account_id: uuid.nullable(),
    category_id: uuid.nullable(),
    description: z.string(),
    amount_cents: int.describe('Diferente de 0. Negativo só em despesa: estorno ou crédito.'),
    occurred_on: date.describe('Data da compra ou do lançamento.'),
    due_date: date.nullable().describe('Vencimento (itens fora do cartão).'),
    settled_at: timestamp.nullable().describe('Quando foi marcado como pago (fora do cartão).'),
    is_settled: z
      .boolean()
      .describe(
        'Pago. Cartão de crédito: a fatura do ciclo está paga. Outras contas: `settled_at` ' +
          'preenchido.',
      ),
    counterparty_person_id: uuid.nullable().describe('Fonte da receita ou beneficiário.'),
    split_rule_id: uuid.nullable(),
    shares: z.array(Share).describe('Partes das outras pessoas, por nome.'),
    my_amount_cents: int.describe('A minha parte: `amount_cents` menos as partes dos outros.'),
    installment_plan_id: uuid.nullable(),
    installment_number: int.nullable(),
    installments_count: int.nullable().describe('Total de parcelas do plano, para mostrar `6/10`.'),
    recurring_template_id: uuid.nullable(),
    notes: z.string().nullable(),
    created_by: uuid.nullable(),
    created_at: timestamp,
    updated_at: timestamp,
  })
  .meta({
    id: 'Transaction',
    description: 'Lançamento: uma linha de despesa ou receita da planilha.',
    examples: [
      {
        id: '70000000-0000-4000-8000-000000000001',
        cycle_id: 'e4000000-0000-4000-8000-000000000001',
        type: 'expense',
        account_id: 'c2000000-0000-4000-8000-000000000001',
        category_id: 'd3000000-0000-4000-8000-000000000007',
        description: 'Jantar aniversário',
        amount_cents: 24000,
        occurred_on: '2026-12-12',
        due_date: null,
        settled_at: null,
        is_settled: false,
        counterparty_person_id: null,
        split_rule_id: 'f5000000-0000-4000-8000-000000000001',
        shares: [
          {
            person_id: 'a1000000-0000-4000-8000-000000000002',
            person_name: 'Parceira',
            amount_cents: 9600,
          },
        ],
        my_amount_cents: 14400,
        installment_plan_id: null,
        installment_number: null,
        installments_count: null,
        recurring_template_id: null,
        notes: null,
        created_by: '9b2f6c1e-3a4d-4e5f-8a6b-7c8d9e0f1a2b',
        created_at: '2026-12-12T21:10:00Z',
        updated_at: '2026-12-12T21:10:00Z',
      },
    ],
  });

export type TransactionBody = z.output<typeof Transaction>;

const idOrNone = z.union([uuid, z.literal('none')], {
  error: () => "must be a UUID or 'none'",
});

/** Query de `GET {ws}/transactions` (BE-070). */
export const ListTransactionsQuery = z.strictObject({
  cycle_id: uuid.optional().describe('Só lançamentos deste ciclo. O filtro mais comum.'),
  account_id: multi(idOrNone)
    .optional()
    .describe('Contas. Aceita vários (`account_id=…&account_id=…`); `none` = sem conta.'),
  category_id: multi(idOrNone)
    .optional()
    .describe(
      'Categorias. Aceita vários; categoria-pai inclui as subcategorias; `none` = sem categoria.',
    ),
  type: z
    .enum(['expense', 'income'], { error: () => "must be one of 'expense', 'income'" })
    .optional(),
  person_id: uuid.optional().describe('Só lançamentos com parte desta pessoa.'),
  installments: z
    .enum(['only', 'exclude'], { error: () => "must be one of 'only', 'exclude'" })
    .optional()
    .describe('`only`: só parcelas. `exclude`: sem parcelas.'),
  pending_only: boolQuery
    .default(false)
    .describe('`true`: só os não pagos (`is_settled = false`).'),
  q: z
    .string()
    .trim()
    .min(1, 'must not be empty')
    .max(100, 'must be at most 100 characters')
    .optional()
    .describe('Busca na descrição, sem diferenciar maiúsculas nem acentos.'),
  from: date.optional().describe('`occurred_on` a partir deste dia.'),
  to: date.optional().describe('`occurred_on` até este dia.'),
  limit: z.coerce
    .number({ error: () => 'must be an integer between 1 and 500' })
    .int('must be an integer between 1 and 500')
    .min(1, 'must be an integer between 1 and 500')
    .max(500, 'must be an integer between 1 and 500')
    .default(100)
    .describe('Itens por página. Padrão 100, máximo 500.'),
  cursor: z.string().optional().describe('O `next_cursor` da página anterior.'),
});

export type ListTransactionsInput = z.output<typeof ListTransactionsQuery>;

const Totals = z.object({
  count: int,
  amount_cents: int.describe('Soma do valor cheio.'),
  my_amount_cents: int.describe('Soma da minha parte.'),
});

/** Resposta de `GET {ws}/transactions` (BE-070). */
export const TransactionList = z
  .object({
    items: z.array(Transaction),
    next_cursor: z.string().nullable().describe('Cursor da próxima página; `null` na última.'),
    totals: Totals.extend({
      by_account: z
        .array(Totals.extend({ account_id: uuid.nullable().describe('`null` = sem conta.') }))
        .describe('Os mesmos totais por conta, sobre o filtro inteiro.'),
    }).describe('Totais do filtro inteiro (todas as páginas), para o rodapé de cada bloco.'),
  })
  .meta({
    id: 'TransactionList',
    description: 'Uma página de lançamentos e os totais do filtro inteiro.',
    examples: [
      {
        items: [],
        next_cursor:
          'eyJvIjoiMjAyNi0xMi0xMCIsImMiOiIyMDI2LTEyLTEwVDEyOjAwOjAwLjAwMDAwMFoiLCJpIjoiNzAwMDAwMDAtMDAwMC00MDAwLTgwMDAtMDAwMDAwMDAwMDAxIn0',
        totals: {
          count: 38,
          amount_cents: 412350,
          my_amount_cents: 301220,
          by_account: [
            {
              account_id: 'c2000000-0000-4000-8000-000000000001',
              count: 21,
              amount_cents: 268900,
              my_amount_cents: 190110,
            },
            { account_id: null, count: 2, amount_cents: 4500, my_amount_cents: 4500 },
          ],
        },
      },
    ],
  });

export type TransactionListBody = z.output<typeof TransactionList>;
