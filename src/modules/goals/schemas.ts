// Schemas Zod de entrada e saída: fonte única para validação, tipos e OpenAPI.
import { z } from 'zod';
import { boolQuery, cents, color, date, positiveCents, uuid } from '../../lib/schemas.js';

const int = z.number().int();

const goalExample = {
  id: '91000000-0000-4000-8000-000000000001',
  name: 'Reserva de emergência',
  target_cents: 1000000,
  initial_balance_cents: 100000,
  monthly_contribution_cents: 50000,
  target_date: null,
  color: null,
  notes: null,
  balance_cents: 100000,
  remaining_cents: 900000,
  months_left: 18,
  expected_date: '2028-06-01',
  suggested_contribution_cents: null,
  archived_at: null,
};

/** Reserva com saldo e previsão calculados (BE-124). */
export const Goal = z
  .object({
    id: uuid,
    name: z.string(),
    target_cents: int.describe('Alvo da reserva.'),
    initial_balance_cents: int.describe('Quanto já havia antes de usar o app.'),
    monthly_contribution_cents: int.describe('Aporte de cada ciclo; 0 = sem aporte fixo.'),
    target_date: date.nullable().describe('Até quando chegar ao alvo, se houver prazo.'),
    color: z.string().nullable(),
    notes: z.string().nullable(),
    balance_cents: int.describe('Saldo: inicial + aportes − retiradas.'),
    remaining_cents: int.describe('Quanto falta para o alvo; nunca menor que 0.'),
    months_left: int
      .nullable()
      .describe('Meses até o alvo com o aporte atual. 0: já chegou. `null`: sem aporte mensal.'),
    expected_date: date
      .nullable()
      .describe(
        'Mês (dia 1) em que chega ao alvo com o aporte atual, contado do ciclo aberto (ou do mês ' +
          'corrente). `null` se já chegou ou se não há aporte mensal.',
      ),
    suggested_contribution_cents: int
      .nullable()
      .describe(
        'Com `target_date`, quanto aportar por mês para chegar a tempo. 0: já chegou. `null`: sem ' +
          'prazo ou prazo vencido.',
      ),
    archived_at: z.iso.datetime({ offset: true }).nullable(),
  })
  .meta({ id: 'Goal', description: 'Meta ou reserva de dinheiro.', examples: [goalExample] });

export type GoalBody = z.output<typeof Goal>;

/** Resposta de `GET {ws}/goals` (BE-124). */
export const GoalList = z
  .object({ items: z.array(Goal).describe('Por nome, sem diferenciar maiúsculas.') })
  .meta({
    id: 'GoalList',
    description: 'Reservas do workspace.',
    examples: [{ items: [goalExample] }],
  });

export type GoalListBody = z.output<typeof GoalList>;

/** Query de `GET {ws}/goals` (BE-124). */
export const ListGoalsQuery = z.strictObject({
  include_archived: boolQuery.default(false).describe('`true` inclui as arquivadas.'),
});

export type ListGoalsInput = z.output<typeof ListGoalsQuery>;

const nonNegativeCents = cents.nonnegative('must be greater than or equal to 0');

const fields = {
  name: z
    .string({ error: (issue) => (issue.input === undefined ? 'required' : 'must be a string') })
    .trim()
    .min(1, 'must be at least 1 character')
    .max(80, 'must be at most 80 characters')
    .describe('Nome, 1 a 80 caracteres, único entre as ativas (`409 DUPLICATE_NAME`).'),
  target_cents: positiveCents.describe('Alvo, maior que 0.'),
  initial_balance_cents: nonNegativeCents.describe('Quanto já há guardado. Padrão 0.'),
  monthly_contribution_cents: nonNegativeCents.describe('Aporte de cada ciclo. Padrão 0.'),
  target_date: date.nullable().optional().describe('Até quando chegar ao alvo.'),
  color: color.nullable().optional(),
  notes: z
    .string({ error: () => 'must be a string' })
    .trim()
    .max(500, 'must be at most 500 characters')
    .nullable()
    .optional(),
};

const applyToOpenCycles = z.boolean({ error: () => 'must be a boolean' }).default(true);

/** Corpo de `POST {ws}/goals` (BE-124). */
export const CreateGoalBody = z
  .strictObject({
    id: uuid.optional().describe('Gerado pelo cliente (opcional). Repetido dá `409 DUPLICATE_ID`.'),
    ...fields,
    initial_balance_cents: fields.initial_balance_cents.default(0),
    monthly_contribution_cents: fields.monthly_contribution_cents.default(0),
    apply_to_open_cycles: applyToOpenCycles.describe(
      'Padrão `true`: já põe o aporte no checklist dos ciclos não fechados.',
    ),
  })
  .meta({
    id: 'CreateGoal',
    description: 'Cria uma reserva.',
    examples: [
      {
        name: 'Reserva de emergência',
        target_cents: 1000000,
        initial_balance_cents: 100000,
        monthly_contribution_cents: 50000,
      },
    ],
  });

export type CreateGoalInput = z.output<typeof CreateGoalBody>;

/** Corpo de `PATCH {ws}/goals/{id}` (BE-124). */
export const UpdateGoalBody = z
  .strictObject({
    ...fields,
    name: fields.name.optional(),
    target_cents: fields.target_cents.optional(),
    initial_balance_cents: nonNegativeCents
      .optional()
      .describe('Quanto já havia guardado. Mudar recalcula o saldo.'),
    monthly_contribution_cents: nonNegativeCents.optional().describe('Aporte de cada ciclo.'),
    archived: z
      .literal(false, { error: () => 'must be false (use DELETE to archive)' })
      .optional()
      .describe('`false` restaura a reserva. Arquivar é pelo `DELETE`.'),
    apply_to_open_cycles: applyToOpenCycles.describe(
      'Padrão `true`: se o alvo, o saldo inicial ou o aporte mudou, ou se a reserva foi ' +
        'restaurada, recalcula o planejado dos ciclos não fechados.',
    ),
  })
  .meta({
    id: 'UpdateGoal',
    description: 'Edita ou restaura uma reserva. Só os campos enviados mudam.',
    examples: [
      { monthly_contribution_cents: 70000 },
      { target_date: '2027-12-01', apply_to_open_cycles: false },
      { archived: false },
    ],
  });

export type UpdateGoalInput = z.output<typeof UpdateGoalBody>;
