// Recarga prevista e valor por dia de um cartão pré-pago (BE-204, D-048). Função pura, coberta por
// `test/unit/prepaid-topup.test.ts`.
import { addDays, addMonths, clampDay, daysBetween, type IsoDate } from '../../lib/dates.js';

/** A recarga pode cair até uma semana antes do dia previsto, por causa de fim de semana e feriado. */
const EARLY_DAYS = 7;

export interface TopupInput {
  balance_cents: number;
  /** Dia do mês da recarga; `null` sem recarga cadastrada. */
  topup_day: number | null;
  last_topup_on: IsoDate | null;
  /** Último saldo informado: o de abertura ou o de uma conferência. */
  last_checked_on: IsoDate | null;
  today: IsoDate;
}

export interface TopupForecast {
  next_topup_on: IsoDate | null;
  overdue_topup_on: IsoDate | null;
  per_day_cents: number | null;
}

/** A recarga prevista para o mês de `today`, ou `n` meses depois: `day` ou o último dia do mês. */
function expectedOn(today: IsoDate, day: number, n: number): IsoDate {
  const month = addMonths(`${today.slice(0, 8)}01`, n).slice(0, 8);
  const [year, number] = month.split('-').map(Number) as [number, number];
  return `${month}${String(clampDay(year, number, day)).padStart(2, '0')}`;
}

/**
 * Quando cai a próxima recarga, se a última prevista está atrasada e quanto dá por dia até a próxima.
 *
 * - Uma data prevista está coberta por uma recarga feita a partir de 7 dias antes dela. Se já chegou,
 *   informar o saldo a partir dela também a cobre: o valor já inclui a recarga.
 * - Só a data prevista mais recente pode estar atrasada. As mais antigas se acertam conferindo o saldo.
 * - Por dia: o saldo dividido de hoje até a véspera da próxima, para baixo. `null` com recarga
 *   atrasada, porque o saldo está incompleto, e com saldo zerado ou negativo.
 */
export function topupForecast(card: TopupInput): TopupForecast {
  const { topup_day: day, today } = card;
  if (day === null) return { next_topup_on: null, overdue_topup_on: null, per_day_cents: null };

  const toppedUp = (on: IsoDate) =>
    card.last_topup_on !== null && card.last_topup_on >= addDays(on, -EARLY_DAYS);
  const thisMonth = expectedOn(today, day, 0);
  const latest = thisMonth <= today ? thisMonth : expectedOn(today, day, -1);
  const checked = card.last_checked_on !== null && card.last_checked_on >= latest;
  const overdue = toppedUp(latest) || checked ? null : latest;

  let n = thisMonth > today ? 0 : 1;
  while (toppedUp(expectedOn(today, day, n))) n += 1;
  const next = expectedOn(today, day, n);

  return {
    next_topup_on: next,
    overdue_topup_on: overdue,
    per_day_cents:
      overdue || card.balance_cents <= 0
        ? null
        : Math.floor(card.balance_cents / daysBetween(today, next)),
  };
}
