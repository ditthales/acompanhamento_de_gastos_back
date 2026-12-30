// Schemas Zod de entrada e saída: fonte única para validação, tipos e OpenAPI.
import { z } from 'zod';
import {
  boolQuery,
  cents,
  color,
  date,
  positiveCents,
  uuid,
  WsIdParams,
} from '../../lib/schemas.js';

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
    target_cents: int.nullable().describe('Alvo da reserva. `null`: sem alvo.'),
    initial_balance_cents: int.describe('Quanto já havia antes de usar o app.'),
    monthly_contribution_cents: int.describe('Aporte de cada ciclo; 0 = sem aporte fixo.'),
    target_date: date.nullable().describe('Até quando chegar ao alvo, se houver prazo.'),
    color: z.string().nullable(),
    notes: z.string().nullable(),
    balance_cents: int.describe('Saldo: inicial + aportes − retiradas ± ajustes.'),
    remaining_cents: int
      .nullable()
      .describe('Quanto falta para o alvo; nunca menor que 0. `null`: sem alvo.'),
    months_left: int
      .nullable()
      .describe(
        'Meses até o alvo com o aporte atual. 0: já chegou. `null`: sem alvo ou sem aporte mensal.',
      ),
    expected_date: date
      .nullable()
      .describe(
        'Mês (dia 1) em que chega ao alvo com o aporte atual, contado do ciclo aberto (ou do mês ' +
          'corrente). `null` se já chegou ou se não há alvo ou aporte mensal.',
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
  target_cents: positiveCents
    .nullable()
    .describe('Alvo, maior que 0. `null`: sem alvo, e então `target_date` fica `null`.'),
  initial_balance_cents: nonNegativeCents.describe('Quanto já há guardado. Padrão 0.'),
  monthly_contribution_cents: nonNegativeCents.describe('Aporte de cada ciclo. Padrão 0.'),
  target_date: date
    .nullable()
    .optional()
    .describe('Até quando chegar ao alvo. Sem alvo, é ignorada.'),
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
    target_cents: fields.target_cents.default(null),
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
      { name: 'Investimentos', monthly_contribution_cents: 30000 },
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

const movementExample = {
  id: '92000000-0000-4000-8000-000000000001',
  goal_id: goalExample.id,
  kind: 'transfer' as const,
  cycle_id: 'e4000000-0000-4000-8000-000000000001',
  amount_cents: -70000,
  occurred_on: '2026-12-06',
  notes: 'Conserto do carro',
  created_at: '2026-12-06T15:00:00Z',
};

/** Aporte ou retirada de uma reserva (BE-125), ou ajuste do saldo (BE-215). */
export const GoalMovement = z
  .object({
    id: uuid,
    goal_id: uuid,
    kind: z
      .enum(['transfer', 'adjustment'])
      .describe(
        '`transfer`: aporte ou retirada, que conta no ciclo. `adjustment`: o que mudou dentro da ' +
          'reserva, como um rendimento.',
      ),
    cycle_id: uuid.nullable().describe('Ciclo em que conta. `null` no ajuste.'),
    amount_cents: int.describe('Positivo: entrou na reserva. Negativo: saiu.'),
    occurred_on: date,
    notes: z.string().nullable(),
    created_at: z.iso.datetime({ offset: true }),
  })
  .meta({
    id: 'GoalMovement',
    description: 'Dinheiro que entrou (+) ou saiu (−) da reserva.',
    examples: [movementExample],
  });

export type MovementBody = z.output<typeof GoalMovement>;

/** Corpo de `POST {ws}/goals/{id}/movements` (BE-125). */
export const CreateGoalMovementBody = z
  .strictObject({
    id: uuid.optional().describe('Gerado pelo cliente (opcional). Repetido dá `409 DUPLICATE_ID`.'),
    amount_cents: cents
      .refine((v) => v !== 0, 'must not be 0')
      .optional()
      .describe('Positivo: aporte; negativo: retirada. Mande este ou `fulfill_plan`.'),
    fulfill_plan: z
      .literal(true, { error: () => 'must be true' })
      .optional()
      .describe(
        '`true`: aporta o que falta do planejado no ciclo (a caixa do checklist). Nada faltando ' +
          'dá `422 nothing_to_contribute`.',
      ),
    occurred_on: date.optional().describe('Padrão: hoje, no fuso do usuário.'),
    cycle_id: uuid
      .optional()
      .describe('Ciclo em que o movimento conta. Padrão: o que contém `occurred_on`.'),
    notes: z
      .string({ error: () => 'must be a string' })
      .max(500, 'must be at most 500 characters')
      .nullable()
      .optional(),
  })
  .superRefine((m, ctx) => {
    if ((m.amount_cents !== undefined) === (m.fulfill_plan !== undefined)) {
      ctx.addIssue({
        code: 'custom',
        path: ['amount_cents'],
        message: 'send amount_cents or fulfill_plan',
      });
    }
  })
  .meta({
    id: 'CreateGoalMovement',
    description: 'Registra um aporte ou uma retirada.',
    examples: [
      { amount_cents: -70000, notes: 'Conserto do carro' },
      { fulfill_plan: true, cycle_id: 'e4000000-0000-4000-8000-000000000001' },
    ],
  });

export type CreateMovementInput = z.output<typeof CreateGoalMovementBody>;

/** Corpo de `PUT {ws}/goals/{id}/balance` (BE-215). */
export const PutGoalBalanceBody = z
  .strictObject({ balance_cents: nonNegativeCents.describe('Quanto há na reserva agora.') })
  .meta({
    id: 'PutGoalBalance',
    description: 'Ajusta o saldo da reserva.',
    examples: [{ balance_cents: 104250 }],
  });

/** Resposta de `POST {ws}/goals/{id}/movements` (BE-125). */
export const CreateGoalMovementResult = z.object({ movement: GoalMovement, goal: Goal }).meta({
  id: 'CreateGoalMovementResult',
  description: 'O movimento criado e a reserva atualizada.',
  examples: [
    {
      movement: movementExample,
      goal: {
        ...goalExample,
        balance_cents: 30000,
        remaining_cents: 970000,
        months_left: 20,
        expected_date: '2028-08-01',
      },
    },
  ],
});

export type CreateMovementResultBody = z.output<typeof CreateGoalMovementResult>;

/** Query de `GET {ws}/goals/{id}/movements` (BE-125). */
export const ListGoalMovementsQuery = z.strictObject({
  limit: z.coerce
    .number({ error: () => 'must be an integer between 1 and 500' })
    .int('must be an integer between 1 and 500')
    .min(1, 'must be an integer between 1 and 500')
    .max(500, 'must be an integer between 1 and 500')
    .default(100)
    .describe('Itens por página. Padrão 100, máximo 500.'),
  cursor: z.string().optional().describe('O `next_cursor` da página anterior.'),
});

export type ListMovementsInput = z.output<typeof ListGoalMovementsQuery>;

/** Resposta de `GET {ws}/goals/{id}/movements` (BE-125). */
export const GoalMovementList = z
  .object({
    items: z.array(GoalMovement).describe('Do mais recente para o mais antigo (`occurred_on`).'),
    next_cursor: z.string().nullable().describe('Cursor da próxima página; `null` na última.'),
  })
  .meta({
    id: 'GoalMovementList',
    description: 'Uma página dos aportes, retiradas e ajustes da reserva.',
    examples: [{ items: [movementExample], next_cursor: null }],
  });

export type MovementListBody = z.output<typeof GoalMovementList>;

export const GoalPlanParams = WsIdParams.extend({ goalId: uuid });

/** Corpo de `PUT {ws}/cycles/{id}/goals/{goalId}/plan` (BE-126). */
export const PutGoalPlanBody = z
  .strictObject({
    planned_cents: cents
      .nonnegative('must be greater than or equal to 0')
      .describe('Quanto aportar neste ciclo. 0: neste ciclo não vou guardar.'),
  })
  .meta({
    id: 'PutGoalPlan',
    description: 'Aporte planejado da reserva num ciclo.',
    examples: [{ planned_cents: 0 }],
  });

export type PutGoalPlanInput = z.output<typeof PutGoalPlanBody>;

/** Resposta de `PUT {ws}/cycles/{id}/goals/{goalId}/plan` (BE-126). */
export const GoalPlan = z
  .object({
    goal_id: uuid,
    cycle_id: uuid,
    planned_cents: int.describe('Aporte planejado para o ciclo.'),
    deposited_cents: int.describe('Quanto já foi aportado no ciclo.'),
    pending_cents: int.describe('O que falta do planejado. Já aportado: 0.'),
  })
  .meta({
    id: 'GoalPlan',
    description: 'O planejado de uma reserva num ciclo e quanto dele já foi aportado.',
    examples: [
      {
        goal_id: goalExample.id,
        cycle_id: movementExample.cycle_id,
        planned_cents: 30000,
        deposited_cents: 10000,
        pending_cents: 20000,
      },
    ],
  });

export type GoalPlanBody = z.output<typeof GoalPlan>;

/** Resposta de `GET {ws}/cycles/{id}/goals` (BE-216). */
export const CycleGoals = z
  .object({
    items: z
      .array(
        z.object({
          goal_id: uuid,
          name: z.string(),
          color: z.string().nullable(),
          archived_at: z.iso.datetime({ offset: true }).nullable(),
          target_cents: int
            .nullable()
            .describe('O alvo de hoje, e não o que havia no ciclo. `null`: sem alvo.'),
          target_date: date.nullable().describe('A data desejada de hoje, se houver.'),
          opening_cents: int.describe(
            'Saldo no começo do ciclo: inicial + aportes e retiradas dos ciclos anteriores + ' +
              'ajustes antes de `start_date`.',
          ),
          planned_cents: int.describe('Aporte planejado para o ciclo.'),
          pending_cents: int.describe('O que falta aportar do planejado. Ciclo fechado: 0.'),
          deposited_cents: int.describe('Quanto foi aportado no ciclo.'),
          withdrawn_cents: int.describe('Quanto foi retirado no ciclo, sem sinal.'),
          adjusted_cents: int.describe(
            'Soma dos ajustes do saldo com data no período do ciclo. Negativo: diminuiu.',
          ),
          closing_cents: int.describe(
            '`opening + deposited − withdrawn + adjusted`: só o que aconteceu.',
          ),
          expected_closing_cents: int.describe(
            '`closing_cents` + o que falta aportar neste ciclo e nos não fechados anteriores.',
          ),
          movements: z
            .array(GoalMovement)
            .describe(
              'Aportes e retiradas do ciclo e ajustes do período, do mais antigo para o mais novo.',
            ),
        }),
      )
      .describe(
        'Por nome. As que têm planejado ou movimento no ciclo, arquivadas ou não, e as não ' +
          'arquivadas criadas até o fim dele.',
      ),
  })
  .meta({
    id: 'CycleGoals',
    description: 'As reservas vistas por um ciclo: como começaram, o que mudou e como terminaram.',
    examples: [
      {
        items: [
          {
            goal_id: goalExample.id,
            name: 'Viagem',
            color: '#3D85C6',
            archived_at: null,
            target_cents: 1000000,
            target_date: '2027-07-01',
            opening_cents: 300000,
            planned_cents: 50000,
            pending_cents: 50000,
            deposited_cents: 0,
            withdrawn_cents: 70000,
            adjusted_cents: 0,
            closing_cents: 230000,
            expected_closing_cents: 280000,
            movements: [movementExample],
          },
        ],
      },
    ],
  });

export type CycleGoalsBody = z.output<typeof CycleGoals>;
