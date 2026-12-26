import { describe, expect, it } from 'vitest';
import { addDays } from '../../src/lib/dates.js';
import { demoCycles } from '../../src/modules/demo/dates.js';

const current = (today: string) => demoCycles(today)[3]!;

describe('datas da demonstração (BE-192)', () => {
  it.each([
    ['2027-01-01', '2026-12-18', '2027-01-17'],
    ['2027-03-14', '2027-02-28', '2027-03-27'],
    ['2027-03-15', '2027-03-01', '2027-03-31'],
    ['2027-02-28', '2027-02-14', '2027-03-13'],
    ['2028-02-29', '2028-02-15', '2028-03-14'],
    ['2028-03-14', '2028-02-28', '2028-03-27'], // 14 dias antes é 29/02
    ['2026-12-31', '2026-12-17', '2027-01-16'],
    ['2027-01-14', '2026-12-28', '2027-01-27'], // 14 dias antes é 31/12
  ])('hoje %s: o ciclo atual vai de %s a %s', (today, start, end) => {
    expect(current(today)).toMatchObject({ start_date: start, end_date: end });
  });

  it('em todos os dias de um ano bissexto: 9 ciclos seguidos, com hoje entre o dia 14 e o 17', () => {
    for (let today = '2028-01-01'; today <= '2028-12-31'; today = addDays(today, 1)) {
      const cycles = demoCycles(today);
      expect(cycles, today).toHaveLength(9);
      const { start_date: start, end_date: end } = cycles[3]!;
      expect(today >= addDays(start, 14) && today <= addDays(start, 17), today).toBe(true);
      expect(today <= end, today).toBe(true);
      for (const [i, cycle] of cycles.entries()) {
        expect(cycle.start_date.slice(8), today).toBe(start.slice(8));
        expect(cycle.reference_month, today).toBe(`${cycle.start_date.slice(0, 7)}-01`);
        if (i > 0) expect(addDays(cycles[i - 1]!.end_date, 1), today).toBe(cycle.start_date);
      }
    }
  });
});
