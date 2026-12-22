// Situação de um orçamento (BE-122). Função pura.
import type { BudgetStatusValue } from './schemas.js';

/** A partir de quanto do limite o orçamento avisa que está perto do fim: 80%. */
const NEAR_PERCENT = 80;

export interface BudgetUsage {
  remaining_cents: number;
  percent: number;
  status: BudgetStatusValue;
}

/**
 * Quanto resta e a situação do limite. `percent` = gasto ÷ limite, com 3 casas; gasto negativo
 * (estornos) dá 0, e limite 0 dá 0 sem gasto e 1 com gasto. A situação sai dos centavos, e não do
 * `percent` arredondado: um centavo acima do limite já é `over`.
 */
export function budgetUsage(limitCents: number, spentCents: number): BudgetUsage {
  const remaining_cents = limitCents - spentCents;
  if (spentCents <= 0) return { remaining_cents, percent: 0, status: 'ok' };
  if (limitCents === 0) return { remaining_cents, percent: 1, status: 'over' };
  const status =
    spentCents > limitCents
      ? 'over'
      : spentCents * 100 >= limitCents * NEAR_PERCENT
        ? 'near'
        : 'ok';
  return { remaining_cents, percent: Math.round((spentCents / limitCents) * 1000) / 1000, status };
}
