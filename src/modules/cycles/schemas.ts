// Schemas Zod de entrada e saída: fonte única para validação, tipos e OpenAPI.
import { z } from 'zod';
import { date, month, multi, uuid } from '../../lib/schemas.js';

/** Estado do ciclo (enum `cycle_status` do banco). */
export const CycleStatus = z
  .enum(['planned', 'open', 'closed'], {
    error: () => "must be one of 'planned', 'open', 'closed'",
  })
  .describe(
    '`planned` (ciclo futuro em simulação, ou fechado que foi reaberto), `open` (o ciclo atual, ' +
      'no máximo um por workspace) ou `closed` (somente leitura).',
  );

export type CycleStatusValue = z.output<typeof CycleStatus>;

/**
 * Ciclo de fatura: o equivalente a uma aba mensal da planilha. Reusado pelas rotas de ciclos
 * (BE-050 a BE-064).
 */
export const Cycle = z
  .object({
    id: uuid,
    label: z.string().describe('Nome do ciclo, como o da aba (`dez-26-jan-27`).'),
    reference_month: month.describe('Dia 1 do mês em que o ciclo começa. Único no workspace.'),
    start_date: date.describe('Primeiro dia do ciclo.'),
    end_date: date.describe('Último dia do ciclo (inclusive).'),
    status: CycleStatus,
    notes: z.string().nullable().describe('Observações livres.'),
    created_at: z.iso.datetime({ offset: true }).describe('Quando o ciclo foi criado.'),
    closed_at: z.iso
      .datetime({ offset: true })
      .nullable()
      .describe('Quando o ciclo foi fechado; `null` se não está fechado.'),
  })
  .meta({
    id: 'Cycle',
    description: 'Ciclo de fatura (uma aba mensal da planilha).',
    examples: [
      {
        id: 'e4000000-0000-4000-8000-000000000001',
        label: 'dez-26-jan-27',
        reference_month: '2026-12-01',
        start_date: '2026-12-05',
        end_date: '2027-01-04',
        status: 'open',
        notes: null,
        created_at: '2026-12-05T10:00:00Z',
        closed_at: null,
      },
    ],
  });

export type CycleBody = z.output<typeof Cycle>;

/** Resposta de `GET {ws}/cycles` (BE-050). */
export const CycleList = z
  .object({
    items: z
      .array(Cycle)
      .describe('Mais novo primeiro (`reference_month` decrescente), como as abas da planilha.'),
  })
  .meta({
    id: 'CycleList',
    description: 'Ciclos do workspace, do mais novo para o mais antigo.',
    examples: [
      {
        items: [
          {
            id: 'e4000000-0000-4000-8000-000000000002',
            label: 'jan-fev-27',
            reference_month: '2027-01-01',
            start_date: '2027-01-05',
            end_date: '2027-02-04',
            status: 'planned',
            notes: null,
            created_at: '2026-12-05T10:00:00Z',
            closed_at: null,
          },
          {
            id: 'e4000000-0000-4000-8000-000000000001',
            label: 'dez-26-jan-27',
            reference_month: '2026-12-01',
            start_date: '2026-12-05',
            end_date: '2027-01-04',
            status: 'open',
            notes: null,
            created_at: '2026-12-05T10:00:00Z',
            closed_at: null,
          },
        ],
      },
    ],
  });

export type CycleListBody = z.output<typeof CycleList>;

/** Query de `GET {ws}/cycles` (BE-050). */
export const ListCyclesQuery = z.strictObject({
  status: multi(CycleStatus)
    .optional()
    .describe('Filtra pelo estado. Aceita vários: `status=open&status=planned`. Sem ele, todos.'),
  from: month
    .optional()
    .describe('Só ciclos com `reference_month` ≥ este mês (dia 1, `YYYY-MM-01`).'),
  to: month
    .optional()
    .describe(
      'Só ciclos com `reference_month` ≤ este mês (dia 1, `YYYY-MM-01`). Para ver ciclos mais ' +
        'antigos, peça de novo com `to` = mês anterior ao último recebido.',
    ),
  limit: z.coerce
    .number({ error: () => 'must be an integer between 1 and 120' })
    .int('must be an integer between 1 and 120')
    .min(1, 'must be an integer between 1 and 120')
    .max(120, 'must be an integer between 1 and 120')
    .default(24)
    .describe('Quantos ciclos devolver, de 1 a 120. Padrão 24.'),
});

export type ListCyclesInput = z.output<typeof ListCyclesQuery>;

/** Query de `GET {ws}/cycles/suggest` (BE-051). */
export const SuggestCycleQuery = z.strictObject({
  date: date.describe('Data do lançamento (`YYYY-MM-DD`). Obrigatória.'),
  account_id: uuid
    .optional()
    .describe(
      'Conta do lançamento (opcional). Se for cartão de crédito, uma compra depois do ' +
        'fechamento da fatura cai no ciclo seguinte. Conta de outro workspace dá ' +
        '`422 INVALID_REFERENCE`.',
    ),
});

export type SuggestCycleInput = z.output<typeof SuggestCycleQuery>;

/** Resumo do ciclo sugerido (BE-051). */
export const CycleSummary = Cycle.pick({
  id: true,
  label: true,
  reference_month: true,
  status: true,
}).meta({ id: 'CycleSummary', description: 'Resumo de um ciclo: id, nome, mês e estado.' });

export type CycleSummaryBody = z.output<typeof CycleSummary>;

/** Motivo da sugestão de ciclo (BE-051). */
export const SuggestReason = z
  .enum(['date_in_cycle', 'after_card_closing', 'no_cycle_for_date'])
  .describe(
    '`date_in_cycle`: o ciclo que contém a data. `after_card_closing`: compra no cartão depois ' +
      'do fechamento da fatura, vai para o ciclo seguinte (`cycle` pode ser `null` se ele ainda ' +
      'não existe). `no_cycle_for_date`: nenhum ciclo contém a data.',
  );

export type SuggestReasonValue = z.output<typeof SuggestReason>;

/** Resposta de `GET {ws}/cycles/suggest` (BE-051). */
export const CycleSuggestion = z
  .object({
    cycle: CycleSummary.nullable().describe(
      'O ciclo sugerido, ou `null` quando ele ainda não existe (o frontend oferece "criar ciclo").',
    ),
    reference_month: month.describe(
      'Mês de referência do ciclo sugerido. Quando `cycle` é `null` por `no_cycle_for_date`, é ' +
        'uma aproximação: o dia 1 do mês da data (a API não sabe em que dia os ciclos começam).',
    ),
    reason: SuggestReason,
  })
  .meta({
    id: 'CycleSuggestion',
    description: 'Em qual ciclo cai um lançamento, pela data e pelo cartão.',
    examples: [
      {
        cycle: {
          id: 'e4000000-0000-4000-8000-000000000003',
          label: 'jan-fev-27',
          reference_month: '2027-01-01',
          status: 'planned',
        },
        reference_month: '2027-01-01',
        reason: 'after_card_closing',
      },
      { cycle: null, reference_month: '2027-03-01', reason: 'no_cycle_for_date' },
    ],
  });

export type CycleSuggestionBody = z.output<typeof CycleSuggestion>;

/** Resposta de `GET {ws}/cycles/{id}` (BE-053): o ciclo e os vizinhos para navegar entre meses. */
export const CycleDetail = Cycle.extend({
  previous_id: uuid
    .nullable()
    .describe('Ciclo anterior pelo `reference_month`; `null` se este é o primeiro.'),
  next_id: uuid
    .nullable()
    .describe('Ciclo seguinte pelo `reference_month`; `null` se este é o último.'),
}).meta({
  id: 'CycleDetail',
  description: 'Ciclo com os ids do anterior e do seguinte, para navegar entre os meses.',
  examples: [
    {
      id: 'e4000000-0000-4000-8000-000000000001',
      label: 'dez-26-jan-27',
      reference_month: '2026-12-01',
      start_date: '2026-12-05',
      end_date: '2027-01-04',
      status: 'open',
      notes: null,
      created_at: '2026-12-05T10:00:00Z',
      closed_at: null,
      previous_id: 'e4000000-0000-4000-8000-000000000000',
      next_id: 'e4000000-0000-4000-8000-000000000002',
    },
  ],
});

export type CycleDetailBody = z.output<typeof CycleDetail>;
