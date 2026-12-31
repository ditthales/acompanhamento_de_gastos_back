// Schemas Zod de entrada e saída: fonte única para validação, tipos e OpenAPI.
import { z } from 'zod';
import { boolQuery, cents, date, multi, uuid } from '../../lib/schemas.js';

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
    custom_dates: z
      .boolean()
      .describe(
        'O vencimento de um lançamento gerado (recorrente ou parcela) foi ajustado à mão neste ' +
          'ciclo: nenhum recálculo mexe nele.',
      ),
    custom_amount: z
      .boolean()
      .describe(
        'O valor ou a divisão de um lançamento de recorrente foi ajustado à mão neste ciclo: a ' +
          'edição do recorrente não mexe neles.',
      ),
    settled_at: timestamp.nullable().describe('Quando foi marcado como pago (fora do cartão).'),
    is_settled: z
      .boolean()
      .describe(
        'Pago. Cartão de crédito: a fatura do ciclo está quitada (paga em parte não conta). Outras contas: `settled_at` ' +
          'preenchido.',
      ),
    counterparty_person_id: uuid
      .nullable()
      .describe('Quem me paga a receita ou recebe a despesa; o valor entra na conta dela.'),
    paid_by_person_id: uuid
      .nullable()
      .describe(
        'Quem pagou a despesa; `null` = eu. Se foi outra pessoa, devo a ela `my_amount_cents`.',
      ),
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
        custom_dates: false,
        custom_amount: false,
        settled_at: null,
        is_settled: false,
        counterparty_person_id: null,
        paid_by_person_id: null,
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

/** Resumo do parcelamento de uma parcela, no detalhe do lançamento (BE-072). */
export const InstallmentPlanSummary = z
  .object({
    id: uuid,
    description: z.string(),
    installments_count: z.number().int().describe('Total de parcelas.'),
    installment_amount_cents: z.number().int().describe('Valor de cada parcela, em centavos.'),
  })
  .meta({
    id: 'InstallmentPlanSummary',
    description: 'O plano da parcela, para mostrar "6/10 de Notebook" e levar à edição do plano.',
  });

/** Resposta de `GET {ws}/transactions/{id}` (BE-072): o Lançamento e, se parcela, o plano. */
export const TransactionDetail = Transaction.extend({
  installment_plan: InstallmentPlanSummary.optional().describe(
    'Só nas parcelas: o resumo do parcelamento.',
  ),
}).meta({
  id: 'TransactionDetail',
  description: 'Lançamento com o resumo do parcelamento, quando é parcela.',
  examples: [
    {
      id: '70000000-0000-4000-8000-000000000006',
      cycle_id: 'e4000000-0000-4000-8000-000000000001',
      type: 'expense',
      account_id: 'c2000000-0000-4000-8000-000000000002',
      category_id: 'd3000000-0000-4000-8000-000000000009',
      description: 'Notebook',
      amount_cents: 28063,
      occurred_on: '2026-12-05',
      due_date: null,
      custom_dates: false,
      custom_amount: false,
      settled_at: null,
      is_settled: false,
      counterparty_person_id: null,
      paid_by_person_id: null,
      split_rule_id: null,
      shares: [],
      my_amount_cents: 28063,
      installment_plan_id: '90000000-0000-4000-8000-000000000001',
      installment_number: 6,
      installments_count: 10,
      recurring_template_id: null,
      notes: null,
      created_by: null,
      created_at: '2026-07-05T03:00:00Z',
      updated_at: '2026-07-05T03:00:00Z',
      installment_plan: {
        id: '90000000-0000-4000-8000-000000000001',
        description: 'Notebook',
        installments_count: 10,
        installment_amount_cents: 28063,
      },
    },
  ],
});

export type TransactionDetailBody = z.output<typeof TransactionDetail>;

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
  person_id: uuid
    .optional()
    .describe(
      'Só lançamentos com parte desta pessoa, pagos por ela, ou receitas e despesas com ela.',
    ),
  installments: z
    .enum(['only', 'exclude'], { error: () => "must be one of 'only', 'exclude'" })
    .optional()
    .describe('`only`: só parcelas. `exclude`: sem parcelas.'),
  budget: z
    .literal('general', { error: () => "must be 'general'" })
    .optional()
    .describe(
      '`general`: só os gastos que contam no orçamento geral do ciclo de cada um, com ou sem limite ' +
        'definido. Ficam de fora recorrentes, parcelas e o que tem outro orçamento.',
    ),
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
  expense_cents: int.describe('Despesas, valor cheio. Estorno (despesa negativa) reduz.'),
  income_cents: int.describe('Receitas, valor cheio.'),
  my_expense_cents: int.describe('Despesas, minha parte.'),
  my_income_cents: int.describe('Receitas, minha parte.'),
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
        next_cursor: null,
        totals: {
          count: 2,
          expense_cents: 65000,
          income_cents: 900000,
          my_expense_cents: 65000,
          my_income_cents: 900000,
          by_account: [
            {
              account_id: 'c2000000-0000-4000-8000-000000000001',
              count: 2,
              expense_cents: 65000,
              income_cents: 900000,
              my_expense_cents: 65000,
              my_income_cents: 900000,
            },
          ],
        },
      },
    ],
  });

export type TransactionListBody = z.output<typeof TransactionList>;

const MAX_AMOUNT = 1e11;

/** Valor de lançamento: inteiro diferente de 0, em módulo até 10¹¹ centavos. */
const amount = cents
  .refine((v) => v !== 0, 'must not be 0')
  .refine((v) => Math.abs(v) <= MAX_AMOUNT, 'must be at most 100000000000 in absolute value');

/** Parte manual de outra pessoa (BE-071). */
export const ShareInput = z.strictObject({
  person_id: uuid,
  amount_cents: amount.describe('Parte da pessoa, com o mesmo sinal do valor do lançamento.'),
});

export type ShareInputValue = z.output<typeof ShareInput>;

/** Repetir a pessoa nas partes manuais dá `400`. */
export function noRepeatedPerson(shares: ShareInputValue[] | undefined, ctx: z.RefinementCtx) {
  const seen = new Set<string>();
  shares?.forEach((s, i) => {
    if (seen.has(s.person_id)) {
      ctx.addIssue({
        code: 'custom',
        path: ['shares', i, 'person_id'],
        message: 'must not repeat a person',
      });
    }
    seen.add(s.person_id);
  });
}

/** Corpo de `POST {ws}/transactions` (BE-071). */
export const CreateTransactionBody = z
  .strictObject({
    id: uuid.optional().describe('Gerado pelo cliente (opcional). Repetido dá `409 DUPLICATE_ID`.'),
    type: z
      .enum(['expense', 'income'], { error: () => "must be one of 'expense', 'income'" })
      .describe('`expense` (despesa ou estorno) ou `income` (receita).'),
    description: z
      .string({ error: () => 'must be a string' })
      .trim()
      .min(1, 'must be at least 1 character')
      .max(140, 'must be at most 140 characters'),
    amount_cents: amount.describe('Diferente de 0. Negativo só em despesa: estorno ou crédito.'),
    occurred_on: date.describe('Data da compra ou do lançamento.'),
    cycle_id: uuid
      .optional()
      .describe('Ciclo. Sem ele, usa a sugestão de `GET {ws}/cycles/suggest` pela data e conta.'),
    account_id: uuid.nullable().optional().describe('Conta ativa.'),
    category_id: uuid
      .nullable()
      .optional()
      .describe('Categoria ativa, de `scope` compatível com `type`.'),
    due_date: date.nullable().optional().describe('Vencimento, para contas a vencer.'),
    settled: z
      .boolean({ error: () => 'must be a boolean' })
      .optional()
      .describe(
        'Pago. Ausente: fora do cartão e sem `due_date` nasce pago; com `due_date`, pendente. ' +
          'No cartão, `true` dá `422 settle_statement_instead` (pague a fatura).',
      ),
    counterparty_person_id: uuid
      .nullable()
      .optional()
      .describe(
        'Quem paga a receita (ex.: a mesada do pai) ou recebe a despesa. O valor entra na conta da ' +
          'pessoa no ciclo (despesa no cartão, não: quem é pago é a fatura).',
      ),
    paid_by_person_id: uuid
      .nullable()
      .optional()
      .describe(
        'Quem pagou, se não fui eu (`null` ou o id de "eu"). Só em despesa sem conta; as partes ' +
          'só podem ser de quem pagou, e eu devo a ela `my_amount_cents`. Nasce sempre pago.',
      ),
    split_rule_id: uuid.nullable().optional().describe('Regra de divisão. Exclusivo com `shares`.'),
    shares: z
      .array(ShareInput)
      .max(10, 'must have at most 10 items')
      .optional()
      .describe('Partes manuais das outras pessoas. Exclusivo com `split_rule_id`.'),
    notes: z
      .string({ error: () => 'must be a string' })
      .max(1000, 'must be at most 1000 characters')
      .nullable()
      .optional(),
  })
  .superRefine((t, ctx) => {
    noRepeatedPerson(t.shares, ctx);
    if (t.type === 'income' && t.amount_cents < 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['amount_cents'],
        message: 'must be positive for income',
      });
    }
  })
  .meta({
    id: 'CreateTransaction',
    description:
      'Lança uma despesa, receita ou estorno. Parcelas e recorrentes não são criadas aqui: ' +
      'nascem do plano e do ciclo.',
    examples: [
      {
        type: 'expense',
        description: 'Jantar aniversário',
        amount_cents: 24000,
        occurred_on: '2026-12-12',
        account_id: 'c2000000-0000-4000-8000-000000000001',
        category_id: 'd3000000-0000-4000-8000-000000000007',
        split_rule_id: 'f5000000-0000-4000-8000-000000000001',
      },
      {
        type: 'expense',
        description: 'Condomínio',
        amount_cents: 65000,
        occurred_on: '2026-12-05',
        due_date: '2026-12-10',
        account_id: 'c2000000-0000-4000-8000-000000000003',
        category_id: 'd3000000-0000-4000-8000-000000000002',
      },
      {
        type: 'expense',
        description: 'Estorno passagem',
        amount_cents: -35000,
        occurred_on: '2026-12-14',
        account_id: 'c2000000-0000-4000-8000-000000000002',
        category_id: 'd3000000-0000-4000-8000-000000000005',
      },
      {
        type: 'expense',
        description: 'Uber mãe',
        amount_cents: 2350,
        occurred_on: '2026-12-13',
        account_id: 'c2000000-0000-4000-8000-000000000001',
        category_id: 'd3000000-0000-4000-8000-000000000011',
        shares: [{ person_id: 'a1000000-0000-4000-8000-000000000003', amount_cents: 2350 }],
      },
      {
        type: 'expense',
        description: 'Jantar',
        amount_cents: 40000,
        occurred_on: '2026-12-12',
        category_id: 'd3000000-0000-4000-8000-000000000007',
        paid_by_person_id: 'a1000000-0000-4000-8000-000000000002',
        shares: [{ person_id: 'a1000000-0000-4000-8000-000000000002', amount_cents: 20000 }],
      },
      {
        type: 'income',
        description: 'Mesada',
        amount_cents: 50000,
        occurred_on: '2026-12-05',
        due_date: '2026-12-05',
        counterparty_person_id: 'a1000000-0000-4000-8000-000000000004',
        category_id: 'd3000000-0000-4000-8000-000000000014',
      },
    ],
  });

export type CreateTransactionInput = z.output<typeof CreateTransactionBody>;

/**
 * Corpo de `PATCH {ws}/transactions/{id}` (BE-073): os campos de BE-071, todos opcionais, sem
 * `id`. O sinal (receita positiva) é conferido no serviço, com o estado final.
 */
export const UpdateTransactionBody = z
  .strictObject(CreateTransactionBody.shape)
  .omit({ id: true })
  .partial()
  .extend({
    cycle_id: uuid
      .optional()
      .describe('Move para outro ciclo. O atual e o de destino precisam aceitar escrita.'),
    settled: z
      .boolean({ error: () => 'must be a boolean' })
      .optional()
      .describe(
        'Pago. Ausente: mantém. No cartão, `true` dá `422 settle_statement_instead` (pague a ' +
          'fatura).',
      ),
    split_rule_id: uuid
      .nullable()
      .optional()
      .describe('Regra de divisão: recalcula as partes. `null` com `shares: []`: 100% meu.'),
    shares: z
      .array(ShareInput)
      .max(10, 'must have at most 10 items')
      .optional()
      .describe('Partes manuais das outras pessoas (substituem as atuais). `[]`: sem partes.'),
    custom_dates: z
      .literal(false, { error: () => 'must be false' })
      .optional()
      .describe(
        '`false`, sem `due_date`: descarta o ajuste do vencimento e volta ao dia do cadastro ' +
          '(recorrente ou conta do parcelamento).',
      ),
    custom_amount: z
      .literal(false, { error: () => 'must be false' })
      .optional()
      .describe(
        '`false`, sem valor nem divisão: descarta o ajuste e volta ao valor e à divisão atuais do ' +
          'recorrente.',
      ),
  })
  .refine((b) => b.custom_dates === undefined || b.due_date === undefined, {
    path: ['custom_dates'],
    error: 'must not be sent with due_date',
  })
  .refine(
    (b) =>
      b.custom_amount === undefined ||
      (b.amount_cents === undefined && b.split_rule_id === undefined && b.shares === undefined),
    {
      path: ['custom_amount'],
      error: 'must not be sent with amount_cents, split_rule_id or shares',
    },
  )
  .superRefine((t, ctx) => noRepeatedPerson(t.shares, ctx))
  .meta({
    id: 'UpdateTransaction',
    description:
      'Corrige um lançamento. Parcela: só `notes`, `occurred_on` e, fora do cartão, `due_date` e ' +
      '`custom_dates` (o resto é do parcelamento).',
    examples: [
      { amount_cents: 26000 },
      { split_rule_id: null, shares: [] },
      { cycle_id: 'e4000000-0000-4000-8000-000000000002' },
      { notes: 'Pago pela Parceira no Pix' },
      { due_date: '2026-12-28' },
      { custom_dates: false },
      { custom_amount: false },
    ],
  });

export type UpdateTransactionInput = z.output<typeof UpdateTransactionBody>;

/** Corpo opcional de `POST {ws}/transactions/{id}/settle` (BE-075). */
export const SettleTransactionBody = z
  .strictObject({
    settled_at: z.iso
      .datetime({ offset: true, error: () => 'must be an ISO 8601 date-time with offset' })
      .optional()
      .describe('Quando foi paga ou recebida. Padrão: agora.'),
  })
  .nullish()
  .meta({
    id: 'SettleTransaction',
    description: 'Dados do pagamento do lançamento. O corpo pode ser omitido.',
    examples: [{}, { settled_at: '2026-12-10T12:00:00Z' }],
  });

export type SettleTransactionInput = z.output<typeof SettleTransactionBody>;
