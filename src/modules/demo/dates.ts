import { addDays, addMonths, defaultEnd, type IsoDate } from '../../lib/dates.js';

/** 3 ciclos fechados, o atual e 5 planejados. */
export const CLOSED_CYCLES = 3;
export const PLANNED_CYCLES = 5;
/** Quantos dias antes de hoje o ciclo atual começa. */
const DAYS_INTO_CYCLE = 14;

export interface DemoCycle {
  start_date: IsoDate;
  end_date: IsoDate;
  reference_month: IsoDate;
}

/**
 * Os ciclos da demonstração, do mais antigo ao mais novo, todos começando no mesmo dia do mês. O atual
 * (`[CLOSED_CYCLES]`) começou 14 dias antes de `today`; se cairia nos dias 29 a 31, no dia 28, para
 * esse dia existir em todos os meses. Assim hoje está sempre entre o 14º e o 17º dia do ciclo.
 */
export function demoCycles(today: IsoDate): DemoCycle[] {
  const date = addDays(today, -DAYS_INTO_CYCLE);
  const current = date.slice(8) > '28' ? `${date.slice(0, 8)}28` : date;
  return Array.from({ length: CLOSED_CYCLES + 1 + PLANNED_CYCLES }, (_, i) => {
    const start = addMonths(current, i - CLOSED_CYCLES);
    return {
      start_date: start,
      end_date: defaultEnd(start),
      reference_month: `${start.slice(0, 8)}01`,
    };
  });
}
