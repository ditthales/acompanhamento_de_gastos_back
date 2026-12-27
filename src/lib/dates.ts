/**
 * Datas de calendário como strings `YYYY-MM-DD`, com aritmética em UTC (sem fuso), para não errar
 * por horário de verão. Funções puras, cobertas por `test/unit/dates.test.ts`.
 *
 * As datas da fatura (`statementDates`, BE-155) saem de `dayInCycle`, a mesma regra dos recorrentes.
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
 * de `end_date`, `end_date`. Usado no vencimento de parcelas fora do cartão (BE-087), dos
 * recorrentes (BE-094) e das faturas (BE-155). Ex.: ciclo 2026-12-05 → 2027-01-04, dia 15 → `2026-12-15`; dia 3 →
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

/** Fechamento e vencimento de uma fatura. */
export interface StatementDates {
  /** `null`: cartão sem dia de fechamento. */
  closingDate: IsoDate | null;
  dueDate: IsoDate | null;
}

/**
 * Datas da fatura de um cartão num ciclo (BE-155, D-016): a fatura do ciclo é a que **vence** nele.
 *
 * - Vencimento: `dayInCycle(ciclo, due_day)`.
 * - Fechamento: o último `closing_day` **antes** do vencimento, que pode ser anterior ao início do
 *   ciclo. Sem `closing_day`, `null`.
 *
 * Ex.: ciclo 2026-12-28 → 2027-01-27; fecha 28 e vence 5 → `2026-12-28` e `2027-01-05`; fecha 20 e
 * vence 28 → `2026-12-20` e `2026-12-28`.
 */
export function statementDates(
  cycle: { start_date: IsoDate; end_date: IsoDate },
  account: { closing_day: number | null; due_day: number | null },
): StatementDates {
  if (account.due_day == null) return { closingDate: null, dueDate: null };
  const dueDate = dayInCycle(cycle, account.due_day);
  if (account.closing_day == null) return { closingDate: null, dueDate };
  const sameMonth = onDay(dueDate, account.closing_day);
  const closingDate =
    sameMonth < dueDate ? sameMonth : onDay(addMonths(onDay(dueDate, 1), -1), account.closing_day);
  return { closingDate, dueDate };
}

/** Dias de `from` até `to` (`to − from`): `daysBetween('2026-12-27', '2027-01-01')` = 5. */
export function daysBetween(from: IsoDate, to: IsoDate): number {
  const utc = ({ year, month, day }: Ymd) => Date.UTC(year, month - 1, day);
  return (utc(parse(to)) - utc(parse(from))) / 86_400_000;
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
