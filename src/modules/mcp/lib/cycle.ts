import { z } from 'zod';
import type { CycleBody } from '../../cycles/schemas.js';
import { isoDate } from './fields.js';

/** O ciclo a que uma resposta se refere: o agente confere se é o que a pessoa pediu. */
export const CycleOut = z.object({
  id: z.string(),
  name: z.string(),
  month: z.string().describe('Mês em que o ciclo começa (`AAAA-MM`).'),
  start_date: isoDate,
  end_date: isoDate.describe('Último dia, inclusive.'),
  status: z
    .enum(['planned', 'open', 'closed'])
    .describe('`open`: o atual. `planned`: ainda não começou. `closed`: encerrado.'),
});

export const cycleOut = (cycle: CycleBody): z.output<typeof CycleOut> => ({
  id: cycle.id,
  name: cycle.label,
  month: cycle.reference_month.slice(0, 7),
  start_date: cycle.start_date,
  end_date: cycle.end_date,
  status: cycle.status,
});
