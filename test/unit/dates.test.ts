import { describe, expect, it } from 'vitest';
import {
  addDays,
  addMonths,
  clampDay,
  dayInCycle,
  daysInMonth,
  defaultEnd,
  defaultLabel,
  monthsBetween,
  statementClosingDate,
  statementDueDate,
} from '../../src/lib/dates.js';

describe('lib/dates (BE-031)', () => {
  it('daysInMonth', () => {
    expect(daysInMonth(2027, 1)).toBe(31);
    expect(daysInMonth(2027, 2)).toBe(28);
    expect(daysInMonth(2028, 2)).toBe(29);
    expect(daysInMonth(2026, 4)).toBe(30);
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

  describe('statementClosingDate', () => {
    const cycle = { start_date: '2026-12-05', end_date: '2027-01-04' };

    it('fechamento dia 3 em ciclo 2026-12-05 → 2027-01-04 = 2027-01-03', () => {
      expect(statementClosingDate(cycle, { closing_day: 3 })).toBe('2027-01-03');
    });

    it('fechamento no próprio end_date', () => {
      expect(statementClosingDate(cycle, { closing_day: 4 })).toBe('2027-01-04');
    });

    it('fechamento depois do dia do end_date volta para o mês anterior', () => {
      expect(statementClosingDate(cycle, { closing_day: 20 })).toBe('2026-12-20');
    });

    it('fechamento antes do start_date usa o end_date', () => {
      const short = { start_date: '2027-01-10', end_date: '2027-01-20' };
      expect(statementClosingDate(short, { closing_day: 25 })).toBe('2027-01-20');
      expect(statementClosingDate(short, { closing_day: 5 })).toBe('2027-01-20');
    });

    it('sem closing_day: end_date', () => {
      expect(statementClosingDate(cycle, { closing_day: null })).toBe('2027-01-04');
    });

    it('fechamento dia 31 em ciclo que termina em fevereiro', () => {
      expect(
        statementClosingDate(
          { start_date: '2027-02-01', end_date: '2027-02-28' },
          { closing_day: 31 },
        ),
      ).toBe('2027-02-28');
      expect(
        statementClosingDate(
          { start_date: '2027-01-15', end_date: '2027-02-14' },
          { closing_day: 31 },
        ),
      ).toBe('2027-01-31');
      expect(
        statementClosingDate(
          { start_date: '2028-02-01', end_date: '2028-02-29' },
          { closing_day: 31 },
        ),
      ).toBe('2028-02-29');
    });
  });

  describe('statementDueDate', () => {
    it('vencimento dia 10 depois de 2027-01-03 = 2027-01-10', () => {
      expect(statementDueDate('2027-01-03', { due_day: 10 })).toBe('2027-01-10');
    });

    it('fechamento dia 28 com vencimento dia 5: mês seguinte', () => {
      expect(statementDueDate('2027-01-28', { due_day: 5 })).toBe('2027-02-05');
      expect(statementDueDate('2026-12-28', { due_day: 5 })).toBe('2027-01-05');
    });

    it('vencimento no mesmo dia do fechamento vai para o mês seguinte', () => {
      expect(statementDueDate('2027-01-10', { due_day: 10 })).toBe('2027-02-10');
    });

    it('vencimento dia 31 limitado ao fim do mês', () => {
      expect(statementDueDate('2027-02-03', { due_day: 31 })).toBe('2027-02-28');
      expect(statementDueDate('2027-01-31', { due_day: 31 })).toBe('2027-02-28');
      expect(statementDueDate('2027-02-28', { due_day: 30 })).toBe('2027-03-30');
    });

    it('sem due_day: null', () => {
      expect(statementDueDate('2027-01-03', { due_day: null })).toBeNull();
    });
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
