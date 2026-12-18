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
