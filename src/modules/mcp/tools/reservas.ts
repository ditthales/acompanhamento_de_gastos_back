import { z } from 'zod';
import { countMovements, listMovements } from '../../goals/movements.js';
import type { GoalBody, MovementBody } from '../../goals/schemas.js';
import {
  amount,
  cursorInput,
  dateCursor,
  isoDate,
  Money,
  money,
  PAGE_SIZE,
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
    'Dinheiro guardado, com ou sem um alvo: quanto já tem, quanto falta, o aporte por ciclo e quando chega ' +
    'ao alvo. Use para "quanto já juntei para a viagem?" e "quando completo a reserva de emergência?". ' +
    'Com `goal`, traz também os aportes, as retiradas e os ajustes dela, para "quanto guardei em novembro?".' +
    USER_TEXT_WARNING,
  scope: 'finance:read',
  usesPointOfView: false,
  input: z.strictObject({
    goal: z
      .string()
      .optional()
      .describe('Só esta reserva, pelo nome, com `movements`. Sem ele, todas as ativas.'),
    cursor: cursorInput,
  }),
  output: z.object({
    goals: z.array(
      z.object({
        name: z.string(),
        user_text: userText({ notes: z.string().nullable() }),
        balance: amount('Quanto já tem.'),
        target: Money.nullable().describe('O alvo. `null`: reserva sem alvo.'),
        remaining: Money.nullable().describe('Quanto falta. `null`: sem alvo.'),
        monthly_contribution: amount('Aporte de cada ciclo. Zero: sem aporte fixo.'),
        target_date: isoDate.nullable().describe('Prazo, se houver.'),
        expected_month: z
          .string()
          .nullable()
          .describe(
            'Mês em que chega ao alvo com o aporte atual. `null`: já chegou, sem alvo ou sem aporte.',
          ),
        suggested_contribution: Money.nullable().describe(
          'Quanto guardar por mês para chegar no prazo.',
        ),
        is_archived: z.boolean(),
      }),
    ),
    movements: z
      .array(
        z.object({
          type: z
            .enum(['deposit', 'withdrawal', 'adjustment_up', 'adjustment_down'])
            .describe(
              '`deposit`: guardei. `withdrawal`: tirei. `adjustment_*`: o saldo foi corrigido para mais ' +
                '(em geral, um rendimento) ou para menos, sem dinheiro meu entrar ou sair.',
            ),
          amount: amount('Sempre positivo.'),
          occurred_on: isoDate,
          user_text: userText({ notes: z.string().nullable() }),
        }),
      )
      .optional()
      .describe(
        'Aportes, retiradas e ajustes, do mais recente para o mais antigo. Só com `goal`, e aí `total_items` e ' +
          '`next_cursor` são deles. O saldo inicial da reserva não é um aporte.',
      ),
    ...pageFields,
  }),
  async run(ctx, { goal, cursor }) {
    const { tx, ws } = ctx;
    const goals = await allGoals(ctx);
    if (goal === undefined) {
      const active = goals.filter((g) => g.archived_at === null);
      const { page, paging } = paginate(active, cursor);
      return { goals: page.map(toGoalOut), ...paging };
    }
    const wanted = pickNamed('a reserva', goal, goals);
    const found = await listMovements(tx, ws.id, wanted.id, {
      ...dateCursor(cursor),
      limit: PAGE_SIZE,
    });
    return {
      goals: [toGoalOut(wanted)],
      movements: found.items.map((m) => ({
        type: movementType(m),
        amount: money(Math.abs(m.amount_cents)),
        occurred_on: m.occurred_on,
        user_text: { notes: m.notes },
      })),
      total_items: await countMovements(tx, ws.id, wanted.id),
      next_cursor: found.next_cursor,
    };
  },
});

function movementType({
  kind,
  amount_cents,
}: MovementBody): 'deposit' | 'withdrawal' | 'adjustment_up' | 'adjustment_down' {
  if (kind === 'adjustment') return amount_cents > 0 ? 'adjustment_up' : 'adjustment_down';
  return amount_cents > 0 ? 'deposit' : 'withdrawal';
}

function toGoalOut(g: GoalBody) {
  return {
    name: g.name,
    user_text: { notes: g.notes },
    balance: money(g.balance_cents),
    target: g.target_cents === null ? null : money(g.target_cents),
    remaining: g.remaining_cents === null ? null : money(g.remaining_cents),
    monthly_contribution: money(g.monthly_contribution_cents),
    target_date: g.target_date,
    expected_month: g.expected_date?.slice(0, 7) ?? null,
    suggested_contribution:
      g.suggested_contribution_cents === null ? null : money(g.suggested_contribution_cents),
    is_archived: g.archived_at !== null,
  };
}
