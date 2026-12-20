/**
 * Datas de calendário como strings `YYYY-MM-DD`, com aritmética em UTC (sem fuso), para não errar
 * por horário de verão. Funções puras, cobertas por `test/unit/dates.test.ts`.
 *
 * BE-031 criou as funções que a fatura usa (`clampDay`, `addMonths`, `statementClosingDate`,
 * `statementDueDate`); BE-052 completa com as de ciclo (datas padrão e mês de referência).
 */

/** Data `YYYY-MM-DD` (o `date` do PostgreSQL, que o pool devolve como string). */
export type IsoDate = string;

interface Ymd {
  year: number;
  /** 1 a 12. */
  month: number;
  day: number;
}

function parse(date: IsoDate): Ymd {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) throw new RangeError(`invalid date: ${date}`);
  return { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) };
}

function format({ year, month, day }: Ymd): IsoDate {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** Quantos dias tem o mês (`month` de 1 a 12). */
export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** `day` limitado ao último dia do mês: `clampDay(2027, 2, 31)` = 28. */
export function clampDay(year: number, month: number, day: number): number {
  return Math.min(day, daysInMonth(year, month));
}

/** Mês seguinte (ou anterior) `n` vezes, mantendo o ano certo. */
function shiftMonth(year: number, month: number, n: number): { year: number; month: number } {
  const index = year * 12 + (month - 1) + n;
  return { year: Math.floor(index / 12), month: (index % 12) + 1 };
}

/**
 * Soma `n` meses (pode ser negativo) com o dia limitado ao fim do mês:
 * `addMonths('2027-01-31', 1)` = `'2027-02-28'`.
 */
export function addMonths(date: IsoDate, n: number): IsoDate {
  const d = parse(date);
  const { year, month } = shiftMonth(d.year, d.month, n);
  return format({ year, month, day: clampDay(year, month, d.day) });
}

/** O dia `day` (limitado ao fim do mês) no mesmo mês e ano de `date`. */
function onDay(date: IsoDate, day: number): IsoDate {
  const d = parse(date);
  return format({ year: d.year, month: d.month, day: clampDay(d.year, d.month, day) });
}

/**
 * Data de fechamento da fatura de um cartão num ciclo: o último dia `D ≤ end_date` cujo dia é
 * `clampDay(closing_day)`, desde que `D ≥ start_date`; senão, `end_date`. Sem `closing_day`,
 * `end_date`. Ex.: ciclo 2026-12-05 → 2027-01-04, fechamento dia 3 → `2027-01-03`.
 */
export function statementClosingDate(
  cycle: { start_date: IsoDate; end_date: IsoDate },
  account: { closing_day: number | null },
): IsoDate {
  if (account.closing_day == null) return cycle.end_date;
  let candidate = onDay(cycle.end_date, account.closing_day);
  if (candidate > cycle.end_date)
    candidate = onDay(addMonths(cycle.end_date, -1), account.closing_day);
  return candidate >= cycle.start_date ? candidate : cycle.end_date;
}

/**
 * Data de vencimento a partir do fechamento: o primeiro dia **depois** do fechamento cujo dia é
 * `clampDay(due_day)`, ou seja, no mesmo mês se cair depois, senão no mês seguinte. Ex.: fechamento
 * `2027-01-03` com vencimento dia 10 → `2027-01-10`; fechamento dia 28 com vencimento dia 5 → dia 5
 * do mês seguinte. Sem `due_day` (conta que não é cartão), `null`.
 */
export function statementDueDate(
  closing: IsoDate,
  account: { due_day: number | null },
): IsoDate | null {
  if (account.due_day == null) return null;
  const sameMonth = onDay(closing, account.due_day);
  if (sameMonth > closing) return sameMonth;
  return onDay(addMonths(onDay(closing, 1), 1), account.due_day);
}

/**
 * Meses entre dois meses de referência (`a − b`), ignorando o dia:
 * `monthsBetween('2026-12-01', '2026-07-01')` = 5; negativo quando `a` vem antes de `b`.
 */
export function monthsBetween(a: IsoDate, b: IsoDate): number {
  const x = parse(a);
  const y = parse(b);
  return (x.year - y.year) * 12 + (x.month - y.month);
}

/**
 * Dia `day` dentro do ciclo: o primeiro dia `≥ start_date` cujo dia é `clampDay(day)`; se passar
 * de `end_date`, `end_date`. Usado no vencimento de parcelas fora do cartão (BE-087) e dos
 * recorrentes (BE-094). Ex.: ciclo 2026-12-05 → 2027-01-04, dia 15 → `2026-12-15`; dia 3 →
 * `2027-01-03`.
 */
export function dayInCycle(
  cycle: { start_date: IsoDate; end_date: IsoDate },
  day: number,
): IsoDate {
  let candidate = onDay(cycle.start_date, day);
  if (candidate < cycle.start_date)
    candidate = onDay(addMonths(onDay(cycle.start_date, 1), 1), day);
  return candidate > cycle.end_date ? cycle.end_date : candidate;
}

/** Soma `n` dias (pode ser negativo): `addDays('2027-01-04', 1)` = `'2027-01-05'`. */
export function addDays(date: IsoDate, n: number): IsoDate {
  const d = parse(date);
  const t = new Date(Date.UTC(d.year, d.month - 1, d.day + n));
  return format({ year: t.getUTCFullYear(), month: t.getUTCMonth() + 1, day: t.getUTCDate() });
}

/**
 * Fim padrão de um ciclo que começa em `start` (BE-052): um mês depois, menos um dia, com o dia
 * limitado ao fim do mês. `2027-01-05` → `2027-02-04`; `2026-12-01` → `2026-12-31`;
 * `2027-01-31` → `2027-02-27` (31/01 + 1 mês = 28/02).
 */
export function defaultEnd(start: IsoDate): IsoDate {
  return addDays(addMonths(start, 1), -1);
}

const MONTH_ABBR = [
  'jan',
  'fev',
  'mar',
  'abr',
  'mai',
  'jun',
  'jul',
  'ago',
  'set',
  'out',
  'nov',
  'dez',
];

/**
 * Nome padrão do ciclo (BE-052), como as abas da planilha: mesmo mês → `dez-26`; anos iguais →
 * `nov-dez-26`; anos diferentes → `dez-26-jan-27`.
 */
export function defaultLabel(start: IsoDate, end: IsoDate): string {
  const s = parse(start);
  const e = parse(end);
  const m = (d: Ymd) => MONTH_ABBR[d.month - 1]!;
  const y = (d: Ymd) => String(d.year % 100).padStart(2, '0');
  if (s.year === e.year && s.month === e.month) return `${m(s)}-${y(s)}`;
  if (s.year === e.year) return `${m(s)}-${m(e)}-${y(e)}`;
  return `${m(s)}-${y(s)}-${m(e)}-${y(e)}`;
}
