// Schemas Zod de entrada e saída: fonte única para validação, tipos e OpenAPI.
import { z } from 'zod';
import { boolQuery, uuid } from '../../lib/schemas.js';

/** Método de divisão (enum `split_method` do banco). */
export const SplitMethod = z
  .enum(['income_proportional', 'percent', 'equal'], {
    error: () => "must be one of 'income_proportional', 'percent', 'equal'",
  })
  .describe(
    'Como dividir: `income_proportional` (proporcional à renda de cada um), `percent` ' +
      '(percentual fixo, soma 100) ou `equal` (partes iguais).',
  );

export type SplitMethodValue = z.output<typeof SplitMethod>;

/** Participante de uma regra, com o nome da pessoa e a proporção calculada pelo banco. */
export const Participant = z
  .object({
    person_id: uuid,
    person_name: z.string().describe('Nome da pessoa.'),
    is_self: z.boolean().describe('`true` para a pessoa "eu" do workspace.'),
    percent: z
      .number()
      .nullable()
      .describe('Percentual (0 a 100) quando `method = percent`; senão `null`.'),
    income_cents: z
      .number()
      .int()
      .nullable()
      .describe('Renda em centavos quando `method = income_proportional`; senão `null`.'),
    ratio: z
      .number()
      .describe(
        'Proporção da pessoa na regra (0 a 1; as de uma regra somam 1), de ' +
          '`split_rule_ratios`. Só leitura, arredondada a 6 casas para exibição.',
      ),
  })
  .meta({ id: 'SplitRuleParticipant', description: 'Participante de uma regra de divisão.' });

export type ParticipantBody = z.output<typeof Participant>;

const ruleExample = {
  id: 'f5000000-0000-4000-8000-000000000001',
  name: 'Casal proporcional à renda',
  method: 'income_proportional',
  archived_at: null,
  participants: [
    {
      person_id: 'a1000000-0000-4000-8000-000000000001',
      person_name: 'Ana',
      is_self: true,
      percent: null,
      income_cents: 900000,
      ratio: 0.6,
    },
    {
      person_id: 'a1000000-0000-4000-8000-000000000002',
      person_name: 'Parceira',
      is_self: false,
      percent: null,
      income_cents: 600000,
      ratio: 0.4,
    },
  ],
} as const;

const motherExample = {
  id: 'f5000000-0000-4000-8000-000000000002',
  name: '100% Mãe',
  method: 'percent',
  archived_at: null,
  participants: [
    {
      person_id: 'a1000000-0000-4000-8000-000000000001',
      person_name: 'Ana',
      is_self: true,
      percent: 0,
      income_cents: null,
      ratio: 0,
    },
    {
      person_id: 'a1000000-0000-4000-8000-000000000003',
      person_name: 'Mãe',
      is_self: false,
      percent: 100,
      income_cents: null,
      ratio: 1,
    },
  ],
} as const;

/**
 * Regra de divisão: substitui a aba `divisão` e a coluna `resp` da planilha. Diz **como** dividir;
 * o valor de cada parte é gravado no lançamento. Reusada pelas rotas de BE-040 a BE-045.
 */
export const SplitRule = z
  .object({
    id: uuid,
    name: z.string().describe('Nome da regra, como aparece no seletor "como dividir".'),
    method: SplitMethod,
    archived_at: z.iso
      .datetime({ offset: true })
      .nullable()
      .describe('Quando a regra foi arquivada; `null` se está ativa.'),
    participants: z
      .array(Participant)
      .describe('Pessoas da regra: "eu" primeiro, depois por nome sem diferenciar maiúsculas.'),
  })
  .meta({ id: 'SplitRule', description: 'Regra de divisão.', examples: [ruleExample] });

export type SplitRuleBody = z.output<typeof SplitRule>;

/** Resposta de `GET {ws}/split-rules/{id}` (BE-042): a regra mais o uso dela. */
export const SplitRuleDetail = SplitRule.extend({
  usage: z
    .object({
      installment_plans: z
        .number()
        .int()
        .describe('Parcelamentos ativos (não cancelados, com parcelas a partir do mês atual).'),
      recurring_templates: z
        .number()
        .int()
        .describe(
          'Recorrentes ativos (não arquivados, sem fim ou com fim no mês atual ou depois).',
        ),
    })
    .describe(
      'Quantos parcelamentos e recorrentes ativos usam a regra. O frontend avisa antes de ' +
        'editá-la: as próximas gerações usam a regra nova.',
    ),
}).meta({
  id: 'SplitRuleDetail',
  description: 'Regra de divisão com o uso dela.',
  examples: [{ ...ruleExample, usage: { installment_plans: 3, recurring_templates: 1 } }],
});

export type SplitRuleDetailBody = z.output<typeof SplitRuleDetail>;

/** Resposta de `GET {ws}/split-rules` (BE-040). */
export const SplitRuleList = z
  .object({
    items: z.array(SplitRule).describe('Regras do workspace por nome, sem diferenciar maiúsculas.'),
  })
  .meta({
    id: 'SplitRuleList',
    description: 'Regras de divisão do workspace.',
    examples: [{ items: [motherExample, ruleExample] }],
  });

export type SplitRuleListBody = z.output<typeof SplitRuleList>;

/** Query de `GET {ws}/split-rules` (BE-040). */
export const ListSplitRulesQuery = z.strictObject({
  include_archived: boolQuery
    .default(false)
    .describe('`true` inclui as regras arquivadas. Padrão `false`.'),
});

export type ListSplitRulesInput = z.output<typeof ListSplitRulesQuery>;

/** `true` se `n` tem no máximo 4 casas decimais (`numeric(7,4)` no banco). */
const hasAtMost4Decimals = (n: number) => Math.abs(n * 1e4 - Math.round(n * 1e4)) < 1e-6;

/**
 * Participante na entrada do `POST` (BE-041) e do `PATCH` (BE-043). Só o campo do método é usado:
 * `percent` em `percent`, `income_cents` em `income_proportional`; o outro é gravado como `NULL`.
 */
export const ParticipantIn = z
  .strictObject({
    person_id: uuid.describe('Pessoa do workspace, ativa.'),
    percent: z
      .number({ error: () => 'must be a number' })
      .min(0, 'must be between 0 and 100')
      .max(100, 'must be between 0 and 100')
      .refine(hasAtMost4Decimals, 'must have at most 4 decimal places')
      .optional()
      .describe('Percentual de 0 a 100, até 4 casas. Exigido quando `method = percent`.'),
    income_cents: z
      .number({ error: () => 'must be an integer' })
      .int('must be an integer')
      .min(0, 'must be greater than or equal to 0')
      .optional()
      .describe('Renda em centavos, inteiro ≥ 0. Exigido quando `method = income_proportional`.'),
  })
  .meta({ id: 'SplitRuleParticipantIn', description: 'Participante de uma regra (entrada).' });

export type ParticipantInput = z.output<typeof ParticipantIn>;

/** Lista de participantes: 1 a 10, sem pessoa repetida (`400`). Reusada pelo `PATCH` (BE-043). */
export const ParticipantsIn = z
  .array(ParticipantIn, { error: () => 'must be an array' })
  .min(1, 'must have at least 1 item')
  .max(10, 'must have at most 10 items')
  .refine(
    (ps) => new Set(ps.map((p) => p.person_id)).size === ps.length,
    'must not repeat a person',
  )
  .describe('1 a 10 participantes, sem pessoa repetida.');

/** Nome da regra: 1 a 60 caracteres, sem espaços nas pontas. */
export const RuleName = z
  .string({ error: (issue) => (issue.input === undefined ? 'required' : 'must be a string') })
  .trim()
  .min(1, 'must be at least 1 character')
  .max(60, 'must be at most 60 characters')
  .describe('Nome da regra, 1 a 60 caracteres, sem espaços nas pontas (são removidos).');

/**
 * Corpo de `POST {ws}/split-rules` (BE-041). As regras de negócio (pessoa "eu", soma dos
 * percentuais, rendas, mínimo de participantes) dão `422 BUSINESS_RULE`; ver `validateRule`.
 */
export const CreateSplitRuleBody = z
  .strictObject({
    id: uuid.optional().describe('Gerado pelo cliente (opcional). Repetido dá `409 DUPLICATE_ID`.'),
    name: RuleName,
    method: SplitMethod,
    participants: ParticipantsIn,
  })
  .meta({
    id: 'CreateSplitRule',
    description: 'Cria uma regra de divisão.',
    examples: [
      {
        name: 'Casal proporcional à renda',
        method: 'income_proportional',
        participants: [
          { person_id: 'a1000000-0000-4000-8000-000000000001', income_cents: 900000 },
          { person_id: 'a1000000-0000-4000-8000-000000000002', income_cents: 600000 },
        ],
      },
      {
        name: '100% Mãe',
        method: 'percent',
        participants: [{ person_id: 'a1000000-0000-4000-8000-000000000003', percent: 100 }],
      },
    ],
  });

export type CreateSplitRuleInput = z.output<typeof CreateSplitRuleBody>;

/** Query de `GET {ws}/split-rules/{id}/preview` (BE-045). */
export const PreviewSplitQuery = z.strictObject({
  amount_cents: z.coerce
    .number({ error: (issue) => (issue.input === undefined ? 'required' : 'must be an integer') })
    .int('must be an integer')
    .refine((v) => v !== 0, 'must not be 0')
    .describe('Valor a dividir, em centavos. Negativo é estorno/crédito; 0 não é aceito.'),
});

export type PreviewSplitInput = z.output<typeof PreviewSplitQuery>;

/** Resposta de `GET {ws}/split-rules/{id}/preview` (BE-045). */
export const SplitPreview = z
  .object({
    amount_cents: z.number().int().describe('O valor pedido.'),
    shares: z
      .array(
        z.object({
          person_id: uuid,
          person_name: z.string(),
          is_self: z.boolean(),
          amount_cents: z
            .number()
            .int()
            .describe('Parte da pessoa. A de "eu" é o resto (fica com o arredondamento).'),
        }),
      )
      .describe('Todas as pessoas da regra, "eu" primeiro, inclusive as de parte 0.'),
    my_amount_cents: z
      .number()
      .int()
      .describe('Parte de "eu": o valor menos as partes dos outros (0 se "eu" não participa).'),
  })
  .meta({
    id: 'SplitPreview',
    description: 'Como um valor seria dividido pela regra.',
    examples: [
      {
        amount_cents: 10001,
        shares: [
          {
            person_id: 'a1000000-0000-4000-8000-000000000001',
            person_name: 'Ana',
            is_self: true,
            amount_cents: 6001,
          },
          {
            person_id: 'a1000000-0000-4000-8000-000000000002',
            person_name: 'Parceira',
            is_self: false,
            amount_cents: 4000,
          },
        ],
        my_amount_cents: 6001,
      },
    ],
  });

export type SplitPreviewBody = z.output<typeof SplitPreview>;

/**
 * Corpo de `PATCH {ws}/split-rules/{id}` (BE-043). `participants` é a lista **completa** e
 * substitui a anterior; trocar `method` exige mandar `participants` (`400`), porque o dado de
 * cada participante depende do método. `{}` devolve a regra como está.
 */
export const UpdateSplitRuleBody = z
  .strictObject({
    name: RuleName.optional(),
    method: SplitMethod.optional().describe(
      'Novo método. Se for diferente do atual, `participants` é obrigatório.',
    ),
    participants: ParticipantsIn.optional().describe(
      'Lista completa de participantes (substitui a anterior), com as validações do `POST`.',
    ),
    reapply_to_open_cycles: z
      .boolean({ error: () => 'must be a boolean' })
      .default(false)
      .describe(
        '`true` recalcula as partes dos lançamentos desta regra em ciclos `open` e `planned`. ' +
          'Os de ciclos `closed` nunca mudam. Padrão `false`: só as próximas gerações usam a ' +
          'regra nova.',
      ),
    archived: z
      .literal(false, { error: () => 'must be false (use DELETE to archive)' })
      .optional()
      .describe('`false` desarquiva a regra. Arquivar é pelo `DELETE`.'),
  })
  .meta({
    id: 'UpdateSplitRule',
    description: 'Edita uma regra de divisão (nome, método, participantes) ou a desarquiva.',
    examples: [
      {
        participants: [
          { person_id: 'a1000000-0000-4000-8000-000000000001', income_cents: 1200000 },
          { person_id: 'a1000000-0000-4000-8000-000000000002', income_cents: 600000 },
        ],
        reapply_to_open_cycles: true,
      },
      { name: 'Casal (renda 2027)' },
      {
        method: 'equal',
        participants: [
          { person_id: 'a1000000-0000-4000-8000-000000000001' },
          { person_id: 'a1000000-0000-4000-8000-000000000002' },
        ],
      },
    ],
  });

export type UpdateSplitRuleInput = z.output<typeof UpdateSplitRuleBody>;

/** Resposta de `PATCH {ws}/split-rules/{id}` (BE-043). */
export const UpdatedSplitRule = SplitRule.extend({
  reapplied_transactions: z
    .number()
    .int()
    .optional()
    .describe(
      'Quantos lançamentos tiveram as partes recalculadas. Só vem com ' +
        '`reapply_to_open_cycles: true`.',
    ),
}).meta({
  id: 'UpdatedSplitRule',
  description: 'Regra de divisão editada.',
  examples: [{ ...ruleExample, reapplied_transactions: 12 }],
});

export type UpdatedSplitRuleBody = z.output<typeof UpdatedSplitRule>;
