// Schemas Zod de entrada e saída: fonte única para validação, tipos e OpenAPI.
import { z } from 'zod';
import { date, month, positiveCents, uuid } from '../../lib/schemas.js';
import { noRepeatedPerson, Share, ShareInput } from '../transactions/schemas.js';

const int = z.number().int();
const timestamp = z.iso.datetime({ offset: true });

const PlanTypeEnum = z.enum(['expense', 'income'], {
  error: () => "must be one of 'expense', 'income'",
});

/** Situação do plano num mês de referência (BE-080 a BE-082). */
export const InstallmentPlanStatus = z
  .object({
    reference_month: date.describe('Mês de referência da "foto" (dia 1).'),
    state: z
      .enum(['active', 'not_started', 'finished', 'cancelled'])
      .describe(
        '`active` (1 ≤ atual ≤ total), `not_started` (atual < 1), `finished` (atual > total) ou ' +
          '`cancelled`.',
      ),
    current_number: int.nullable().describe('Parcela do mês; `null` fora do intervalo.'),
    remaining: int.describe('Parcelas que faltam depois da atual (todas, em `not_started`).'),
    outstanding_cents: int.describe(
      'Saldo devedor: a soma das parcelas que faltam depois da atual (todas, em `not_started`).',
    ),
    my_ratio: z
      .number()
      .describe(
        'Minha proporção, pela regra ou pelas partes manuais: 1 sem divisão, 0 numa regra sem "eu" ' +
          '("100% Mãe").',
      ),
    my_installment_cents: int.describe(
      'Minha parte da parcela do mês: `round(parcela × my_ratio)`. Fora do intervalo, usa ' +
        '`installment_amount_cents`.',
    ),
    my_outstanding_cents: int.describe('`round(outstanding_cents × my_ratio)`.'),
    responsibility: z
      .enum(['mine', 'shared', 'others'])
      .describe('`mine` (my_ratio = 1), `shared` (entre 0 e 1) ou `others` (my_ratio = 0).'),
  })
  .meta({ id: 'InstallmentPlanStatus', description: 'Parcela atual, restantes e saldo no mês.' });

/** Objeto Plano (BE-080 a BE-084). */
export const InstallmentPlan = z
  .object({
    id: uuid,
    type: PlanTypeEnum.describe('`expense`: eu pago. `income`: uma pessoa me paga.'),
    description: z.string().describe('Sem o `X/Y`: o número da parcela é calculado.'),
    account_id: uuid
      .nullable()
      .describe('`null` em `income` e no que pago a uma pessoa sem dizer de onde sai.'),
    account_name: z.string().nullable(),
    counterparty_person_id: uuid
      .nullable()
      .describe('Quem me paga ou, em `expense`, para quem vai o dinheiro.'),
    counterparty_person_name: z.string().nullable(),
    due_day: int
      .nullable()
      .describe('Dia combinado com a pessoa. Sem ele, vale o vencimento da conta.'),
    category_id: uuid.nullable(),
    split_rule_id: uuid.nullable().describe('`null` = divisão manual (`shares`) ou 100% meu.'),
    shares: z
      .array(Share)
      .describe(
        'Partes manuais das outras pessoas em cada parcela, por nome. Vazio com regra ou 100% meu.',
      ),
    installment_amount_cents: int.describe('Valor de cada parcela, em centavos.'),
    first_installment_amount_cents: int
      .nullable()
      .describe('Valor da primeira parcela, quando ela é diferente das outras; `null` = igual.'),
    installments_count: int.describe('Total de parcelas (1 a 480).'),
    first_reference_month: date.describe('Mês da parcela 1 (dia 1).'),
    last_reference_month: date.describe('Mês da última parcela (dia 1).'),
    total_amount_cents: int
      .nullable()
      .describe('Valor da compra: a soma das parcelas. `null` se só a parcela foi informada.'),
    purchase_date: date.nullable(),
    cancelled_at: timestamp.nullable().describe('Quitado antecipadamente ou cancelado.'),
    status: InstallmentPlanStatus,
  })
  .meta({
    id: 'InstallmentPlan',
    description: 'Parcelamento ou empréstimo: uma linha da tabela de Prestações.',
    examples: [
      {
        id: '80000000-0000-4000-8000-000000000001',
        type: 'expense',
        description: 'Notebook',
        account_id: 'c2000000-0000-4000-8000-000000000001',
        account_name: 'Inter',
        counterparty_person_id: null,
        counterparty_person_name: null,
        due_day: null,
        category_id: 'd3000000-0000-4000-8000-000000000004',
        split_rule_id: null,
        shares: [],
        installment_amount_cents: 28062,
        first_installment_amount_cents: 28069,
        installments_count: 12,
        first_reference_month: '2026-07-01',
        last_reference_month: '2027-06-01',
        total_amount_cents: 336751,
        purchase_date: '2026-07-02',
        cancelled_at: null,
        status: {
          reference_month: '2026-12-01',
          state: 'active',
          current_number: 6,
          remaining: 6,
          outstanding_cents: 168372,
          my_ratio: 1,
          my_installment_cents: 28062,
          my_outstanding_cents: 168372,
          responsibility: 'mine',
        },
      },
    ],
  });

export type InstallmentPlanBody = z.output<typeof InstallmentPlan>;

/** "Notebook 6/12": o `X/Y` da planilha, que aqui é calculado. */
const COUNTER = /\b\d{1,3}\s*\/\s*\d{1,3}\b/;

/** Corpo de `POST {ws}/installment-plans` (BE-081). */
export const CreateInstallmentPlanBody = z
  .strictObject({
    id: uuid.optional().describe('Gerado pelo cliente (opcional). Repetido dá `409 DUPLICATE_ID`.'),
    description: z
      .string({ error: () => 'must be a string' })
      .trim()
      .min(1, 'must be at least 1 character')
      .max(140, 'must be at most 140 characters')
      .refine((s) => !COUNTER.test(s), 'must not contain the installment counter (X/Y)')
      .describe('1 a 140 caracteres, **sem** o `X/Y` ("Notebook", não "Notebook 6/12").'),
    type: PlanTypeEnum.default('expense').describe(
      '`expense` (padrão): uma compra ou empréstimo que eu pago. `income`: o que uma pessoa me ' +
        'paga em parcelas. Não muda depois.',
    ),
    account_id: uuid
      .nullable()
      .optional()
      .describe(
        'Conta ativa: cartão, loja, empréstimo ou conta. Obrigatória em `expense` sem ' +
          '`counterparty_person_id`; não existe em `income`.',
      ),
    counterparty_person_id: uuid
      .nullable()
      .optional()
      .describe(
        'Pessoa ativa, menos "eu". Em `income`, quem me paga (obrigatória). Em `expense`, para quem ' +
          'vai o dinheiro (opcional, e nunca num cartão): cada parcela entra na conta dela.',
      ),
    due_day: z
      .number({ error: () => 'must be an integer between 1 and 31' })
      .int('must be an integer between 1 and 31')
      .min(1, 'must be an integer between 1 and 31')
      .max(31, 'must be an integer between 1 and 31')
      .nullable()
      .optional()
      .describe(
        'Dia combinado com a pessoa, dentro de cada ciclo. Só com `counterparty_person_id`; sem ' +
          'ele, vale o dia da conta, se houver.',
      ),
    category_id: uuid.nullable().optional().describe('Categoria ativa, do mesmo tipo do plano.'),
    split_rule_id: uuid
      .nullable()
      .optional()
      .describe('Regra ativa. Exclusivo com `shares`. Receita não se divide.'),
    shares: z
      .array(ShareInput)
      .max(10, 'must have at most 10 items')
      .optional()
      .describe(
        'Partes manuais das outras pessoas em **cada parcela** (o resto é meu). A primeira ' +
          'diferente é dividida na mesma proporção. Exclusivo com `split_rule_id`. No `PATCH`, ' +
          'substituem a regra e as partes atuais; `[]`: 100% meu.',
      ),
    installments_count: z
      .number({ error: () => 'must be an integer between 1 and 480' })
      .int('must be an integer between 1 and 480')
      .min(1, 'must be an integer between 1 and 480')
      .max(480, 'must be an integer between 1 and 480')
      .describe('Número de parcelas, 1 a 480.'),
    installment_amount_cents: positiveCents
      .optional()
      .describe('Valor de cada parcela. Este ou `total_amount_cents`; os dois precisam bater.'),
    first_installment_amount_cents: positiveCents
      .optional()
      .describe(
        'Valor da primeira parcela, se a loja cobra um diferente. Com o total, as outras dividem ' +
          'o resto em partes iguais; com `installment_amount_cents`, o total é calculado.',
      ),
    total_amount_cents: positiveCents
      .optional()
      .describe(
        'Valor da compra. Sozinho, a parcela é o total ÷ `installments_count` para baixo, e a ' +
          'primeira leva a diferença: R$ 100,00 em 3x = 33,34 + 33,33 + 33,33.',
      ),
    first_reference_month: month
      .optional()
      .describe(
        'Mês da parcela 1 (dia 1). Este ou `current_installment` + `current_reference_month`.',
      ),
    current_installment: z
      .number({ error: () => 'must be an integer' })
      .int('must be an integer')
      .min(1, 'must be at least 1')
      .optional()
      .describe('Compra antiga: a parcela em que está em `current_reference_month`.'),
    current_reference_month: month
      .optional()
      .describe('Compra antiga: o mês (dia 1) em que está na `current_installment`.'),
    purchase_date: date.nullable().optional().describe('Data da compra.'),
  })
  .superRefine((p, ctx) => noRepeatedPerson(p.shares, ctx))
  .meta({
    examples: [
      {
        description: 'Notebook',
        account_id: 'c2000000-0000-4000-8000-000000000001',
        category_id: 'd3000000-0000-4000-8000-000000000004',
        installments_count: 12,
        total_amount_cents: 336751,
        current_installment: 6,
        current_reference_month: '2026-12-01',
        purchase_date: '2026-07-02',
      },
      {
        type: 'income',
        description: 'Empréstimo',
        counterparty_person_id: 'a1000000-0000-4000-8000-000000000002',
        due_day: 10,
        installments_count: 10,
        installment_amount_cents: 10000,
        current_installment: 4,
        current_reference_month: '2026-12-01',
      },
      {
        description: 'iPhone',
        counterparty_person_id: 'a1000000-0000-4000-8000-000000000002',
        due_day: 10,
        installments_count: 24,
        installment_amount_cents: 30000,
        first_reference_month: '2026-12-01',
      },
    ],
  });

export type CreateInstallmentPlanInput = z.output<typeof CreateInstallmentPlanBody>;

/** Resposta de `POST {ws}/installment-plans` (BE-081). */
export const CreateInstallmentPlanResult = z
  .object({
    plan: InstallmentPlan,
    generated_transactions: int.describe(
      'Parcelas criadas agora, nos ciclos que já existem e aceitam escrita.',
    ),
  })
  .meta({
    id: 'CreateInstallmentPlanResult',
    description: 'O plano criado e quantas parcelas já viraram lançamento.',
  });

export type CreateInstallmentPlanResultBody = z.output<typeof CreateInstallmentPlanResult>;

/** Query de `GET {ws}/installment-plans` (BE-080). */
export const ListInstallmentPlansQuery = z.strictObject({
  month: month
    .optional()
    .describe('Mês de referência da "foto" (dia 1). Padrão: o do ciclo aberto, ou o mês corrente.'),
  state: z
    .enum(['active', 'not_started', 'finished', 'cancelled', 'all'], {
      error: () => "must be one of 'active', 'not_started', 'finished', 'cancelled', 'all'",
    })
    .default('active')
    .describe('Situação no mês. Padrão `active`; `all` traz todos.'),
  type: PlanTypeEnum.default('expense').describe(
    '`expense` (padrão): o que eu pago. `income`: o que me pagam. Os totais seguem o filtro.',
  ),
  account_id: uuid.optional().describe('Só os planos desta conta (o "local" da planilha).'),
});

export type ListInstallmentPlansInput = z.output<typeof ListInstallmentPlansQuery>;

const Sums = z.object({
  monthly_cents: int.describe('Soma das parcelas do mês.'),
  outstanding_cents: int.describe('Soma do saldo devedor.'),
});

/** Resposta de `GET {ws}/installment-plans` (BE-080). */
export const InstallmentPlanList = z
  .object({
    reference_month: date.describe('Mês de referência usado (dia 1).'),
    items: z.array(InstallmentPlan),
    totals: Sums.extend({
      my_monthly_cents: int.describe('Soma da minha parte das parcelas do mês.'),
      my_outstanding_cents: int.describe('Soma da minha parte do saldo devedor.'),
      by_responsibility: z
        .object({
          mine: Sums,
          shared: Sums.extend({
            my_monthly_cents: int.describe('A minha parte das parcelas divididas.'),
          }),
          others: Sums,
        })
        .describe('"Total meu / dividido / de outros" da aba `divisão`, pela proporção real.'),
    }).describe(
      'Somas dos planos **ativos no mês**, qualquer que seja o filtro `state` (respeita ' +
        '`account_id`).',
    ),
  })
  .meta({
    id: 'InstallmentPlanList',
    description: 'A tabela de Prestações do mês e os totais por responsável.',
    examples: [
      {
        reference_month: '2026-12-01',
        items: [],
        totals: {
          monthly_cents: 214500,
          my_monthly_cents: 161200,
          outstanding_cents: 1532000,
          my_outstanding_cents: 1104000,
          by_responsibility: {
            mine: { monthly_cents: 120000, outstanding_cents: 780000 },
            shared: { monthly_cents: 82000, my_monthly_cents: 41200, outstanding_cents: 690000 },
            others: { monthly_cents: 12500, outstanding_cents: 62000 },
          },
        },
      },
    ],
  });

export type InstallmentPlanListBody = z.output<typeof InstallmentPlanList>;

/** Query de `GET {ws}/installment-plans/{id}` (BE-082). */
export const GetInstallmentPlanQuery = z.strictObject({
  month: ListInstallmentPlansQuery.shape.month,
});

export type GetInstallmentPlanInput = z.output<typeof GetInstallmentPlanQuery>;

/** Uma parcela do plano no detalhe (BE-082). */
export const PlanInstallment = z
  .object({
    number: int.describe('Número da parcela, de 1 a `installments_count`.'),
    reference_month: date.describe('Mês da parcela (dia 1).'),
    transaction_id: uuid.nullable().describe('O lançamento da parcela, quando gerado.'),
    cycle_id: uuid.nullable().describe('O ciclo do lançamento, quando gerado.'),
    state: z
      .enum(['generated', 'future', 'not_generated'])
      .describe(
        '`generated` (virou lançamento), `future` (o ciclo do mês ainda não existe) ou ' +
          '`not_generated` (mês antes do primeiro ciclo do app, ciclo fechado ou plano ' +
          'cancelado: não vai ser gerada).',
      ),
    is_settled: z
      .boolean()
      .optional()
      .describe('Só em `generated`: pago (no cartão, a fatura do ciclo está paga).'),
  })
  .meta({ id: 'PlanInstallment', description: 'Uma parcela do plano e se já virou lançamento.' });

/** Resposta de `GET {ws}/installment-plans/{id}` (BE-082): o Plano e as parcelas. */
export const InstallmentPlanDetail = InstallmentPlan.extend({
  installments: z.array(PlanInstallment).describe('Todas as parcelas, da 1ª à última.'),
}).meta({
  id: 'InstallmentPlanDetail',
  description: 'Parcelamento com a lista de parcelas e quais já viraram lançamento.',
  examples: [
    {
      id: '80000000-0000-4000-8000-000000000001',
      type: 'expense',
      description: 'Notebook',
      account_id: 'c2000000-0000-4000-8000-000000000001',
      account_name: 'Inter',
      counterparty_person_id: null,
      counterparty_person_name: null,
      due_day: null,
      category_id: 'd3000000-0000-4000-8000-000000000004',
      split_rule_id: null,
      shares: [],
      installment_amount_cents: 28063,
      first_installment_amount_cents: null,
      installments_count: 4,
      first_reference_month: '2026-11-01',
      last_reference_month: '2027-02-01',
      total_amount_cents: 112252,
      purchase_date: '2026-11-08',
      cancelled_at: null,
      status: {
        reference_month: '2026-12-01',
        state: 'active',
        current_number: 2,
        remaining: 2,
        outstanding_cents: 56126,
        my_ratio: 1,
        my_installment_cents: 28063,
        my_outstanding_cents: 56126,
        responsibility: 'mine',
      },
      installments: [
        {
          number: 1,
          reference_month: '2026-11-01',
          transaction_id: null,
          cycle_id: null,
          state: 'not_generated',
        },
        {
          number: 2,
          reference_month: '2026-12-01',
          transaction_id: '70000000-0000-4000-8000-000000000101',
          cycle_id: 'e4000000-0000-4000-8000-000000000001',
          state: 'generated',
          is_settled: false,
        },
        {
          number: 3,
          reference_month: '2027-01-01',
          transaction_id: '70000000-0000-4000-8000-000000000102',
          cycle_id: 'e4000000-0000-4000-8000-000000000003',
          state: 'generated',
          is_settled: false,
        },
        {
          number: 4,
          reference_month: '2027-02-01',
          transaction_id: null,
          cycle_id: null,
          state: 'future',
        },
      ],
    },
  ],
});

export type InstallmentPlanDetailBody = z.output<typeof InstallmentPlanDetail>;

/** Corpo de `PATCH {ws}/installment-plans/{id}` (BE-083). Só os campos enviados mudam. */
export const UpdateInstallmentPlanBody = z
  .strictObject({
    description: CreateInstallmentPlanBody.shape.description,
    account_id: uuid
      .nullable()
      .describe('Conta ativa. Só em `expense`; `null` só com `counterparty_person_id`.'),
    counterparty_person_id: CreateInstallmentPlanBody.shape.counterparty_person_id.describe(
      'Quem me paga (`income`) ou para quem vai o dinheiro (`expense`). `null`, só em `expense`, tira ' +
        'a pessoa e o `due_day`.',
    ),
    due_day: CreateInstallmentPlanBody.shape.due_day,
    category_id: CreateInstallmentPlanBody.shape.category_id,
    split_rule_id: CreateInstallmentPlanBody.shape.split_rule_id,
    shares: CreateInstallmentPlanBody.shape.shares,
    installments_count: CreateInstallmentPlanBody.shape.installments_count,
    installment_amount_cents: positiveCents.describe(
      'Valor de cada parcela. Sem `first_installment_amount_cents`, todas ficam iguais.',
    ),
    first_installment_amount_cents: positiveCents.describe(
      'Valor da primeira parcela. Sozinho, as outras dividem o resto do total do plano.',
    ),
    total_amount_cents: positiveCents
      .nullable()
      .describe(
        'Valor da compra. Recalcula as parcelas como no `POST`. Sem ele, mudar a parcela ou a ' +
          'quantidade ajusta o total do plano para a soma. `null` apaga.',
      ),
    first_reference_month: month.describe(
      'Mês da parcela 1 (dia 1). Mudar renumera as parcelas dos ciclos abertos e planejados.',
    ),
    purchase_date: CreateInstallmentPlanBody.shape.purchase_date,
  })
  .partial()
  .superRefine((p, ctx) => noRepeatedPerson(p.shares, ctx))
  .meta({ examples: [{ installment_amount_cents: 30000 }, { installments_count: 10 }] });

export type UpdateInstallmentPlanInput = z.output<typeof UpdateInstallmentPlanBody>;

/** Resposta de `PATCH {ws}/installment-plans/{id}` (BE-083). */
export const UpdateInstallmentPlanResult = z
  .object({
    plan: InstallmentPlan,
    updated: int.describe('Parcelas alteradas (inclui as renumeradas, que são recriadas).'),
    created: int.describe('Parcelas criadas porque entraram no intervalo.'),
    deleted: int.describe('Parcelas excluídas porque saíram do intervalo.'),
  })
  .meta({
    id: 'UpdateInstallmentPlanResult',
    description: 'O plano corrigido e o que mudou nas parcelas dos ciclos abertos e planejados.',
  });

export type UpdateInstallmentPlanResultBody = z.output<typeof UpdateInstallmentPlanResult>;

/** Corpo (opcional) de `POST {ws}/installment-plans/{id}/cancel` (BE-084). */
export const CancelInstallmentPlanBody = z
  .strictObject({
    effective_reference_month: month
      .optional()
      .describe(
        'A partir de qual mês (dia 1) as parcelas deixam de existir. Padrão: o mês seguinte ao ' +
          'do ciclo aberto (a parcela do mês atual fica).',
      ),
  })
  .nullish()
  .meta({
    id: 'CancelInstallmentPlan',
    description: 'Quando o cancelamento vale. O corpo pode ser omitido.',
    examples: [{}, { effective_reference_month: '2026-12-01' }],
  });

export type CancelInstallmentPlanInput = z.output<typeof CancelInstallmentPlanBody>;

/** Resposta de `POST {ws}/installment-plans/{id}/cancel` (BE-084). */
export const CancelInstallmentPlanResult = z
  .object({
    plan: InstallmentPlan,
    deleted: int.describe('Parcelas excluídas (0 se o plano já estava cancelado).'),
  })
  .meta({
    id: 'CancelInstallmentPlanResult',
    description: 'O plano cancelado e quantas parcelas saíram dos ciclos abertos e planejados.',
  });

export type CancelInstallmentPlanResultBody = z.output<typeof CancelInstallmentPlanResult>;

/** Query de `GET {ws}/installments/projection` (BE-085). */
export const ProjectionQuery = z.strictObject({
  from: month
    .optional()
    .describe('Primeiro mês (dia 1). Padrão: o do ciclo aberto, ou o mês corrente.'),
  months: z.coerce
    .number({ error: () => 'must be an integer between 1 and 120' })
    .int('must be an integer between 1 and 120')
    .min(1, 'must be an integer between 1 and 120')
    .max(120, 'must be an integer between 1 and 120')
    .default(24)
    .describe('Quantos meses. Padrão 24, máximo 120.'),
});

export type ProjectionInput = z.output<typeof ProjectionQuery>;

/** Resposta de `GET {ws}/installments/projection` (BE-085). */
export const Projection = z
  .object({
    from: date.describe('Primeiro mês da projeção.'),
    items: z
      .array(
        z.object({
          month: date.describe('Mês (dia 1).'),
          total_cents: int.describe('Quanto de parcela se paga no mês.'),
          my_cents: int.describe('A minha parte disso, pela proporção real da regra.'),
          ending_cents: int.describe(
            'Parcelas que terminam neste mês (a coluna "total" da planilha). No mês seguinte, ' +
              '`total_cents` cai por esse valor.',
          ),
          my_ending_cents: int.describe('A minha parte das que terminam.'),
          ending_count: int.describe('Quantos planos terminam neste mês.'),
        }),
      )
      .describe('Exatamente `months` meses consecutivos, sem repetir.'),
  })
  .meta({
    id: 'InstallmentProjection',
    description: 'Projeção de término das prestações: quanto se paga e quanto alivia em cada mês.',
    examples: [
      {
        from: '2026-12-01',
        items: [
          {
            month: '2026-12-01',
            total_cents: 214500,
            my_cents: 161200,
            ending_cents: 18990,
            my_ending_cents: 18990,
            ending_count: 1,
          },
          {
            month: '2027-01-01',
            total_cents: 195510,
            my_cents: 142210,
            ending_cents: 0,
            my_ending_cents: 0,
            ending_count: 0,
          },
        ],
      },
    ],
  });

export type ProjectionBody = z.output<typeof Projection>;

/** Query de `GET {ws}/installments/by-account` (BE-086). */
export const ByAccountQuery = z.strictObject({
  month: ListInstallmentPlansQuery.shape.month,
  max_remaining: z.coerce
    .number({ error: () => 'must be an integer greater than or equal to 0' })
    .int('must be an integer greater than or equal to 0')
    .min(0, 'must be an integer greater than or equal to 0')
    .optional()
    .describe(
      'Conta só os planos com até N parcelas restantes depois da atual (o filtro de contagem ' +
        'da planilha).',
    ),
});

export type ByAccountInput = z.output<typeof ByAccountQuery>;

/** Resposta de `GET {ws}/installments/by-account` (BE-086). */
export const ByAccount = z
  .object({
    reference_month: date.describe('Mês de referência usado (dia 1).'),
    items: z
      .array(
        z.object({
          account_id: uuid.nullable().describe('A conta credora; `null` se o credor é uma pessoa.'),
          account_name: z.string().nullable(),
          kind: z.string().nullable().describe('Tipo da conta: `credit_card`, `loan`, `checking`…'),
          person_id: uuid
            .nullable()
            .describe('A pessoa para quem vai o dinheiro; `null` se o credor é uma conta.'),
          person_name: z.string().nullable(),
          plans_count: int.describe('Planos ativos no mês com este credor.'),
          outstanding_cents: int.describe('"Pra quitar": saldo devedor depois da parcela atual.'),
          monthly_cents: int.describe('"Por mês": soma das parcelas do mês.'),
          my_outstanding_cents: int.describe('A minha parte do saldo devedor.'),
        }),
      )
      .describe(
        'Uma linha por conta ou pessoa com plano ativo no mês, do maior saldo devedor ao menor.',
      ),
  })
  .meta({
    id: 'InstallmentsByAccount',
    description: 'Saldo devedor das prestações por credor (cartão, loja, empréstimo ou pessoa).',
    examples: [
      {
        reference_month: '2026-12-01',
        items: [
          {
            account_id: 'c2000000-0000-4000-8000-000000000001',
            account_name: 'Inter',
            kind: 'credit_card',
            person_id: null,
            person_name: null,
            plans_count: 7,
            outstanding_cents: 640000,
            monthly_cents: 92000,
            my_outstanding_cents: 512000,
          },
          {
            account_id: 'c2000000-0000-4000-8000-000000000004',
            account_name: 'Nu empréstimo',
            kind: 'loan',
            person_id: null,
            person_name: null,
            plans_count: 1,
            outstanding_cents: 420000,
            monthly_cents: 35000,
            my_outstanding_cents: 420000,
          },
        ],
      },
    ],
  });

export type ByAccountBody = z.output<typeof ByAccount>;
