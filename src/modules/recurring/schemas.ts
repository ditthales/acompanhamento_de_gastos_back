// Schemas Zod de entrada e saída: fonte única para validação, tipos e OpenAPI.
import { z } from 'zod';
import { boolQuery, date, month, positiveCents, uuid } from '../../lib/schemas.js';
import { noRepeatedPerson, Share, ShareInput } from '../transactions/schemas.js';

const int = z.number().int();
const timestamp = z.iso.datetime({ offset: true });

/** Objeto Modelo (BE-090 a BE-093). */
export const RecurringTemplate = z
  .object({
    id: uuid,
    type: z.enum(['expense', 'income']).describe('`expense` (despesa) ou `income` (receita).'),
    description: z.string(),
    amount_cents: int.describe('Valor de cada ciclo, em centavos.'),
    account_id: uuid.nullable(),
    category_id: uuid.nullable(),
    counterparty_person_id: uuid
      .nullable()
      .describe('Quem me paga a receita ou recebe a despesa; o valor entra na conta dela.'),
    split_rule_id: uuid.nullable(),
    shares: z
      .array(Share)
      .describe('Partes manuais das outras pessoas, por nome. Vazio com regra ou 100% meu.'),
    day_of_month: int.nullable().describe('Dia de vencimento ou de recebimento (1 a 31).'),
    starts_on_month: date.describe('Primeiro mês (dia 1).'),
    ends_on_month: date.nullable().describe('Último mês (dia 1); `null` = sem fim.'),
    archived_at: timestamp.nullable(),
    is_active_now: z
      .boolean()
      .describe(
        'Não arquivado e o mês do ciclo aberto (ou o mês corrente) está entre o início e o fim.',
      ),
  })
  .meta({
    id: 'RecurringTemplate',
    description: 'Modelo recorrente: vira um lançamento em cada ciclo novo.',
    examples: [
      {
        id: '90000000-0000-4000-8000-000000000001',
        type: 'expense',
        description: 'Condomínio',
        amount_cents: 65000,
        account_id: 'c2000000-0000-4000-8000-000000000003',
        category_id: 'd3000000-0000-4000-8000-000000000002',
        counterparty_person_id: null,
        split_rule_id: null,
        shares: [],
        day_of_month: 10,
        starts_on_month: '2026-01-01',
        ends_on_month: null,
        archived_at: null,
        is_active_now: true,
      },
    ],
  });

export type RecurringTemplateBody = z.output<typeof RecurringTemplate>;

const fields = {
  type: z
    .enum(['expense', 'income'], { error: () => "must be one of 'expense', 'income'" })
    .describe('`expense` (despesa) ou `income` (receita).'),
  description: z
    .string({ error: () => 'must be a string' })
    .trim()
    .min(1, 'must be at least 1 character')
    .max(140, 'must be at most 140 characters'),
  amount_cents: positiveCents.describe('Valor de cada ciclo, maior que 0.'),
  account_id: uuid.nullable().optional().describe('Conta ativa.'),
  category_id: uuid
    .nullable()
    .optional()
    .describe('Categoria ativa, de `scope` compatível com `type`.'),
  counterparty_person_id: uuid
    .nullable()
    .optional()
    .describe('Pessoa ativa: fonte da receita ou beneficiário.'),
  split_rule_id: uuid
    .nullable()
    .optional()
    .describe('Regra ativa. Receita não é dividida (`422 income_cannot_be_split`).'),
  shares: z
    .array(ShareInput)
    .max(10, 'must have at most 10 items')
    .optional()
    .describe(
      'Partes manuais das outras pessoas em cada lançamento (o resto é meu). Exclusivo com ' +
        '`split_rule_id`. No `PATCH`, substituem a regra e as partes atuais; `[]`: 100% meu.',
    ),
  day_of_month: z
    .number({ error: () => 'must be an integer between 1 and 31' })
    .int('must be an integer between 1 and 31')
    .min(1, 'must be an integer between 1 and 31')
    .max(31, 'must be an integer between 1 and 31')
    .nullable()
    .optional()
    .describe('Dia de vencimento ou de recebimento. Mês curto usa o último dia.'),
  starts_on_month: month.describe('Primeiro mês (dia 1).'),
  ends_on_month: month
    .nullable()
    .optional()
    .describe('Último mês (dia 1), igual ou depois do início. Ex.: seguro de 12 meses.'),
};

export const templateFields = fields;

/** `ends_on_month` antes de `starts_on_month` dá `400`. */
export function endsAfterStart(
  t: { starts_on_month?: string | undefined; ends_on_month?: string | null | undefined },
  ctx: z.RefinementCtx,
) {
  if (t.starts_on_month && t.ends_on_month && t.ends_on_month < t.starts_on_month) {
    ctx.addIssue({
      code: 'custom',
      path: ['ends_on_month'],
      message: 'must not be before starts_on_month',
    });
  }
}

/** Corpo de `POST {ws}/recurring-templates` (BE-091). */
export const CreateRecurringTemplateBody = z
  .strictObject({
    id: uuid.optional().describe('Gerado pelo cliente (opcional). Repetido dá `409 DUPLICATE_ID`.'),
    ...fields,
    apply_to_open_cycles: z
      .boolean({ error: () => 'must be a boolean' })
      .default(true)
      .describe(
        'Padrão `true`: já cria o lançamento nos ciclos abertos e planejados cujo mês está no ' +
          'intervalo.',
      ),
  })
  .superRefine(endsAfterStart)
  .superRefine((t, ctx) => noRepeatedPerson(t.shares, ctx))
  .meta({
    examples: [
      {
        type: 'income',
        description: 'Salário',
        amount_cents: 900000,
        account_id: 'c2000000-0000-4000-8000-000000000003',
        category_id: 'd3000000-0000-4000-8000-000000000013',
        day_of_month: 5,
        starts_on_month: '2026-12-01',
      },
    ],
  });

export type CreateRecurringTemplateInput = z.output<typeof CreateRecurringTemplateBody>;

/** Resposta de `POST {ws}/recurring-templates` (BE-091). */
export const CreateRecurringTemplateResult = z
  .object({
    template: RecurringTemplate,
    generated_transactions: int.describe(
      'Lançamentos criados agora nos ciclos abertos e planejados (0 sem `apply_to_open_cycles`).',
    ),
  })
  .meta({
    id: 'CreateRecurringTemplateResult',
    description: 'O modelo criado e quantos lançamentos ele já gerou.',
  });

export type CreateRecurringTemplateResultBody = z.output<typeof CreateRecurringTemplateResult>;

/** Query de `GET {ws}/recurring-templates` (BE-090). */
export const ListRecurringTemplatesQuery = z.strictObject({
  type: z
    .enum(['expense', 'income'], { error: () => "must be one of 'expense', 'income'" })
    .optional()
    .describe('Só despesas (`expense`) ou só receitas (`income`).'),
  include_archived: boolQuery.default(false).describe('`true` inclui os arquivados.'),
});

export type ListRecurringTemplatesInput = z.output<typeof ListRecurringTemplatesQuery>;

/** Resposta de `GET {ws}/recurring-templates` (BE-090). */
export const RecurringTemplateList = z
  .object({
    items: z
      .array(RecurringTemplate)
      .describe('Receitas primeiro, depois por `day_of_month` (sem dia no fim) e descrição.'),
    totals: z
      .object({
        income_cents: int.describe('Soma mensal das receitas ativas agora.'),
        expense_cents: int.describe('Soma mensal das despesas ativas agora.'),
      })
      .describe(
        'Somas dos modelos com `is_active_now`, por tipo, qualquer que seja o filtro `type` ou ' +
          '`include_archived`.',
      ),
  })
  .meta({
    id: 'RecurringTemplateList',
    description: 'Os modelos recorrentes e quanto entra e sai por mês com eles.',
    examples: [{ items: [], totals: { income_cents: 1450000, expense_cents: 382000 } }],
  });

export type RecurringTemplateListBody = z.output<typeof RecurringTemplateList>;

/** Corpo de `PATCH {ws}/recurring-templates/{id}` (BE-092). */
export const UpdateRecurringTemplateBody = z
  .strictObject({
    type: fields.type.optional(),
    description: fields.description.optional(),
    amount_cents: fields.amount_cents.optional(),
    account_id: fields.account_id,
    category_id: fields.category_id,
    counterparty_person_id: fields.counterparty_person_id,
    split_rule_id: fields.split_rule_id,
    shares: fields.shares,
    day_of_month: fields.day_of_month,
    starts_on_month: fields.starts_on_month.optional(),
    ends_on_month: fields.ends_on_month,
    archived: z
      .literal(false, { error: () => 'must be false (use DELETE to archive)' })
      .optional()
      .describe('`false` desarquiva o modelo. Arquivar é pelo `DELETE`.'),
    apply_to_pending: z
      .boolean({ error: () => 'must be a boolean' })
      .default(false)
      .describe(
        'Padrão `false`: a mudança vale só para os próximos ciclos. `true`: corrige também os ' +
          'lançamentos deste modelo ainda pendentes em ciclos não fechados (os pagos não mudam).',
      ),
  })
  .superRefine(endsAfterStart)
  .superRefine((t, ctx) => noRepeatedPerson(t.shares, ctx))
  .meta({
    id: 'UpdateRecurringTemplate',
    description: 'Edita um modelo recorrente. Só os campos enviados mudam.',
    examples: [
      { amount_cents: 70000 },
      { amount_cents: 70000, apply_to_pending: true },
      { shares: [{ person_id: 'a1000000-0000-4000-8000-000000000002', amount_cents: 8000 }] },
      { archived: false },
    ],
  });

export type UpdateRecurringTemplateInput = z.output<typeof UpdateRecurringTemplateBody>;

/** Resposta de `PATCH {ws}/recurring-templates/{id}` (BE-092). */
export const UpdateRecurringTemplateResult = z
  .object({
    template: RecurringTemplate,
    updated_transactions: int.describe(
      'Lançamentos pendentes corrigidos agora (0 sem `apply_to_pending`).',
    ),
  })
  .meta({
    id: 'UpdateRecurringTemplateResult',
    description: 'O modelo editado e quantos lançamentos pendentes foram corrigidos.',
  });

export type UpdateRecurringTemplateResultBody = z.output<typeof UpdateRecurringTemplateResult>;
