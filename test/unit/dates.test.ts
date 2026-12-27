import { describe, expect, it } from 'vitest';
import {
  addDays,
  addMonths,
  clampDay,
  dayInCycle,
  daysBetween,
  daysInMonth,
  defaultEnd,
  defaultLabel,
  monthsBetween,
  statementDates,
} from '../../src/lib/dates.js';

describe('lib/dates (BE-031)', () => {
  it('daysInMonth', () => {
    expect(daysInMonth(2027, 1)).toBe(31);
    expect(daysInMonth(2027, 2)).toBe(28);
    expect(daysInMonth(2028, 2)).toBe(29);
    expect(daysInMonth(2026, 4)).toBe(30);
  });

  it('daysBetween atravessa o mês e o ano', () => {
    expect(daysBetween('2026-12-27', '2027-01-01')).toBe(5);
    expect(daysBetween('2027-02-01', '2027-03-01')).toBe(28);
    expect(daysBetween('2027-01-01', '2027-01-01')).toBe(0);
    expect(daysBetween('2027-01-02', '2027-01-01')).toBe(-1);
  });

  it('clampDay limita ao fim do mês', () => {
    expect(clampDay(2027, 2, 31)).toBe(28);
    expect(clampDay(2028, 2, 31)).toBe(29);
    expect(clampDay(2027, 4, 31)).toBe(30);
    expect(clampDay(2027, 1, 15)).toBe(15);
  });

  it('addMonths limita o dia e atravessa o ano', () => {
    expect(addMonths('2027-01-31', 1)).toBe('2027-02-28');
    expect(addMonths('2028-01-31', 1)).toBe('2028-02-29');
    expect(addMonths('2026-12-05', 1)).toBe('2027-01-05');
    expect(addMonths('2027-01-05', -1)).toBe('2026-12-05');
    expect(addMonths('2027-03-31', -1)).toBe('2027-02-28');
    expect(addMonths('2026-11-15', 14)).toBe('2028-01-15');
    expect(addMonths('2026-11-15', 0)).toBe('2026-11-15');
  });

  it('addMonths recusa data mal formada', () => {
    expect(() => addMonths('2027-1-5', 1)).toThrow(RangeError);
  });
});

describe('statementDates (BE-155)', () => {
  const salary = { start_date: '2026-12-28', end_date: '2027-01-27' };
  const card = (closing_day: number | null, due_day: number | null) => ({ closing_day, due_day });

  it.each([
    // fecha, vence, fechamento, vencimento
    [28, 5, '2026-12-28', '2027-01-05'],
    [1, 8, '2027-01-01', '2027-01-08'],
    [20, 27, '2027-01-20', '2027-01-27'],
    [20, 28, '2026-12-20', '2026-12-28'],
    [25, 1, '2026-12-25', '2027-01-01'],
    [10, 31, '2026-12-10', '2026-12-31'],
  ])('ciclo do salário, fecha %i e vence %i: %s e %s', (closing, due, closingDate, dueDate) => {
    expect(statementDates(salary, card(closing, due))).toEqual({ closingDate, dueDate });
  });

  it('todo vencimento cai dentro do ciclo, e todo fechamento vem antes dele', () => {
    for (let start = 1; start <= 31; start++) {
      const start_date = `2027-01-${String(start).padStart(2, '0')}`;
      const cycle = { start_date, end_date: defaultEnd(start_date) };
      for (let closing = 1; closing <= 31; closing++) {
        for (let due = 1; due <= 31; due++) {
          const r = statementDates(cycle, card(closing, due));
          expect(r.dueDate! >= cycle.start_date && r.dueDate! <= cycle.end_date).toBe(true);
          expect(r.closingDate! < r.dueDate!).toBe(true);
        }
      }
    }
  });

  it('mês cheio: o fechamento pode ser do mês anterior', () => {
    const dec = { start_date: '2026-12-01', end_date: '2026-12-31' };
    expect(statementDates(dec, card(28, 5))).toEqual({
      closingDate: '2026-11-28',
      dueDate: '2026-12-05',
    });
  });

  it('fechamento e vencimento no mesmo dia: fecha um mês antes', () => {
    expect(statementDates(salary, card(10, 10))).toEqual({
      closingDate: '2026-12-10',
      dueDate: '2027-01-10',
    });
  });

  it('dia 31 em mês curto', () => {
    const feb = { start_date: '2027-02-01', end_date: '2027-02-28' };
    expect(statementDates(feb, card(31, 10))).toEqual({
      closingDate: '2027-01-31',
      dueDate: '2027-02-10',
    });
    expect(statementDates(feb, card(20, 31))).toEqual({
      closingDate: '2027-02-20',
      dueDate: '2027-02-28',
    });
  });

  it('ciclo curto em que o dia não cabe: vence no fim dele', () => {
    const short = { start_date: '2027-01-10', end_date: '2027-01-20' };
    expect(statementDates(short, card(3, 25))).toEqual({
      closingDate: '2027-01-03',
      dueDate: '2027-01-20',
    });
  });

  it('sem dia de fechamento ou de vencimento', () => {
    expect(statementDates(salary, card(null, 5))).toEqual({
      closingDate: null,
      dueDate: '2027-01-05',
    });
    expect(statementDates(salary, card(3, null))).toEqual({ closingDate: null, dueDate: null });
  });
});

describe('monthsBetween (BE-050)', () => {
  it('mesmo ano', () => {
    expect(monthsBetween('2026-12-01', '2026-07-01')).toBe(5);
    expect(monthsBetween('2026-07-01', '2026-07-01')).toBe(0);
  });

  it('virada de ano', () => {
    expect(monthsBetween('2027-02-01', '2026-11-01')).toBe(3);
    expect(monthsBetween('2028-01-01', '2026-01-01')).toBe(24);
  });

  it('negativo quando o primeiro vem antes', () => {
    expect(monthsBetween('2026-07-01', '2026-12-01')).toBe(-5);
    expect(monthsBetween('2026-11-01', '2027-02-01')).toBe(-3);
  });
});

describe('dayInCycle (BE-087)', () => {
  const dez = { start_date: '2026-12-05', end_date: '2027-01-04' };

  it('dia depois do início cai no mesmo mês', () => {
    expect(dayInCycle(dez, 15)).toBe('2026-12-15');
    expect(dayInCycle(dez, 5)).toBe('2026-12-05');
  });

  it('dia antes do início cai no mês seguinte', () => {
    expect(dayInCycle(dez, 3)).toBe('2027-01-03');
    expect(dayInCycle(dez, 4)).toBe('2027-01-04');
  });

  it('passa do fim do ciclo: usa end_date', () => {
    expect(dayInCycle({ start_date: '2026-12-05', end_date: '2026-12-20' }, 25)).toBe('2026-12-20');
    expect(dayInCycle({ start_date: '2026-12-05', end_date: '2026-12-31' }, 2)).toBe('2026-12-31');
  });

  it('dia 31 limitado ao fim do mês', () => {
    expect(dayInCycle({ start_date: '2027-02-01', end_date: '2027-02-28' }, 31)).toBe('2027-02-28');
    expect(dayInCycle({ start_date: '2027-01-05', end_date: '2027-02-04' }, 31)).toBe('2027-01-31');
  });
});

describe('datas padrão do ciclo (BE-052)', () => {
  it('addDays atravessa mês e ano', () => {
    expect(addDays('2027-01-04', 1)).toBe('2027-01-05');
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2027-03-01', -1)).toBe('2027-02-28');
  });

  it('defaultEnd: um mês depois menos um dia', () => {
    expect(defaultEnd('2026-12-01')).toBe('2026-12-31');
    expect(defaultEnd('2027-01-05')).toBe('2027-02-04');
    expect(defaultEnd('2026-12-05')).toBe('2027-01-04');
  });

  it('defaultEnd de 31/01: 31/01 + 1 mês = 28/02, fim 27/02', () => {
    expect(defaultEnd('2027-01-31')).toBe('2027-02-27');
  });

  it('defaultLabel', () => {
    expect(defaultLabel('2026-12-01', '2026-12-31')).toBe('dez-26');
    expect(defaultLabel('2026-11-05', '2026-12-04')).toBe('nov-dez-26');
    expect(defaultLabel('2026-12-05', '2027-01-04')).toBe('dez-26-jan-27');
    expect(defaultLabel('2027-01-05', '2027-02-04')).toBe('jan-fev-27');
  });
});
