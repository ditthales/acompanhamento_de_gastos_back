import { z } from 'zod';
import type { GoalBody } from '../../goals/schemas.js';
import {
  amount,
  cursorInput,
  isoDate,
  Money,
  money,
  pageFields,
  paginate,
  USER_TEXT_WARNING,
  userText,
} from '../lib/fields.js';
import { allGoals, pickNamed } from '../lib/resolve.js';
import { defineTool } from '../tool.js';

export const reservas = defineTool({
  name: 'reservas',
  title: 'Reservas e metas',
  description:
    'Dinheiro guardado para um objetivo: quanto já tem, quanto falta, o aporte por ciclo e quando chega ' +
    'ao alvo. Use para "quanto já juntei para a viagem?" e "quando completo a reserva de emergência?".' +
    USER_TEXT_WARNING,
  scope: 'finance:read',
  input: z.strictObject({
    goal: z.string().optional().describe('Só esta reserva, pelo nome. Sem ele, todas as ativas.'),
    cursor: cursorInput,
  }),
  output: z.object({
    goals: z.array(
      z.object({
        name: z.string(),
        user_text: userText({ notes: z.string().nullable() }),
        balance: amount('Quanto já tem.'),
        target: amount('O alvo.'),
        remaining: amount('Quanto falta.'),
        monthly_contribution: amount('Aporte de cada ciclo. Zero: sem aporte fixo.'),
        target_date: isoDate.nullable().describe('Prazo, se houver.'),
        expected_month: z
          .string()
          .nullable()
          .describe(
            'Mês em que chega ao alvo com o aporte atual. `null`: já chegou ou sem aporte.',
          ),
        suggested_contribution: Money.nullable().describe(
          'Quanto guardar por mês para chegar no prazo.',
        ),
        is_archived: z.boolean(),
      }),
    ),
    ...pageFields,
  }),
  async run(ctx, { goal, cursor }) {
    const goals = await allGoals(ctx);
    const wanted =
      goal === undefined
        ? goals.filter((g) => g.archived_at === null)
        : [pickNamed('a reserva', goal, goals)];
    const { page, paging } = paginate(wanted, cursor);
    return { goals: page.map(toGoalOut), ...paging };
  },
});

function toGoalOut(g: GoalBody) {
  return {
    name: g.name,
    user_text: { notes: g.notes },
    balance: money(g.balance_cents),
    target: money(g.target_cents),
    remaining: money(g.remaining_cents),
    monthly_contribution: money(g.monthly_contribution_cents),
    target_date: g.target_date,
    expected_month: g.expected_date?.slice(0, 7) ?? null,
    suggested_contribution:
      g.suggested_contribution_cents === null ? null : money(g.suggested_contribution_cents),
    is_archived: g.archived_at !== null,
  };
}
