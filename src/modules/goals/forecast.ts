// Previsão de uma reserva (BE-124). Funções puras.
import { addMonths, monthsBetween, type IsoDate } from '../../lib/dates.js';

/**
 * Mês (dia 1) em que a reserva chega ao alvo com o aporte atual, contado do mês base. `null` se já
 * chegou, se não há alvo ou aporte mensal ou se a conta passa do ano 9999.
 */
export function expectedDate(baseMonth: IsoDate, monthsLeft: number | null): IsoDate | null {
  if (!monthsLeft) return null;
  const monthsUntilMax = monthsBetween('9999-12-01', baseMonth);
  return monthsLeft > monthsUntilMax ? null : addMonths(baseMonth, monthsLeft);
}

/**
 * Quanto aportar por mês para chegar ao alvo até o mês de `targetDate`, arredondado para cima. No
 * próprio mês base, tudo o que falta. `null` sem alvo, sem data ou se ela já passou; 0 com o alvo
 * atingido.
 */
export function suggestedContribution(
  baseMonth: IsoDate,
  targetDate: IsoDate | null,
  remainingCents: number | null,
): number | null {
  if (!targetDate || remainingCents === null) return null;
  if (remainingCents === 0) return 0;
  const months = monthsBetween(targetDate, baseMonth);
  if (months < 0) return null;
  return Math.ceil(remainingCents / Math.max(months, 1));
}
