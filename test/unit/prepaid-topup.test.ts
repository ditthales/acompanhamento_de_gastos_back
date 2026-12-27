import { describe, expect, it } from 'vitest';
import { topupForecast, type TopupInput } from '../../src/modules/prepaid/topup.js';

const forecast = (card: Partial<TopupInput>) =>
  topupForecast({
    balance_cents: 50000,
    topup_day: 1,
    last_topup_on: null,
    last_checked_on: null,
    today: '2026-12-27',
    ...card,
  });

describe('recarga prevista e valor por dia (BE-204)', () => {
  it('sem recarga cadastrada, sem previsão', () => {
    expect(forecast({ topup_day: null })).toEqual({
      next_topup_on: null,
      overdue_topup_on: null,
      per_day_cents: null,
    });
  });

  it.each<[string, Partial<TopupInput>, string | null, string]>([
    ['saldo informado depois da última', { last_checked_on: '2026-12-27' }, null, '2027-01-01'],
    ['recarga no dia', { last_topup_on: '2026-12-01' }, null, '2027-01-01'],
    ['recarga atrasada, já feita', { last_topup_on: '2026-12-04' }, null, '2027-01-01'],
    ['nada desde a última', { last_topup_on: '2026-11-01' }, '2026-12-01', '2027-01-01'],
    [
      'conferência de antes não vale',
      { last_checked_on: '2026-11-30' },
      '2026-12-01',
      '2027-01-01',
    ],
    ['7 dias antes cobre a próxima', { last_topup_on: '2026-12-25' }, null, '2027-02-01'],
    ['8 dias antes não cobre a próxima', { last_topup_on: '2026-12-24' }, null, '2027-01-01'],
    [
      'conferir o saldo não adianta a próxima',
      { last_checked_on: '2026-12-31', today: '2026-12-31' },
      null,
      '2027-01-01',
    ],
    [
      'no próprio dia já está atrasada',
      { last_checked_on: '2026-12-27', today: '2027-01-01' },
      '2027-01-01',
      '2027-02-01',
    ],
    [
      'conferir no dia dispensa a recarga',
      { last_checked_on: '2027-01-01', today: '2027-01-01' },
      null,
      '2027-02-01',
    ],
    [
      'dia 31 em fevereiro',
      { topup_day: 31, last_topup_on: '2027-01-31', today: '2027-02-10' },
      null,
      '2027-02-28',
    ],
    [
      'dia 31 em abril, no último dia do mês',
      { topup_day: 31, last_topup_on: '2027-03-31', today: '2027-04-30' },
      '2027-04-30',
      '2027-05-31',
    ],
    [
      'dia 29 em fevereiro bissexto',
      { topup_day: 29, last_topup_on: '2028-01-29', today: '2028-02-01' },
      null,
      '2028-02-29',
    ],
  ])('%s', (_, card, overdue, next) => {
    expect(forecast(card)).toMatchObject({ overdue_topup_on: overdue, next_topup_on: next });
  });

  it('por dia: de hoje até a véspera da próxima, para baixo', () => {
    const checked = { last_checked_on: '2026-12-27' };
    expect(forecast(checked).per_day_cents).toBe(10000);
    expect(forecast({ ...checked, balance_cents: 49999 }).per_day_cents).toBe(9999);
    expect(forecast({ ...checked, today: '2026-12-31' }).per_day_cents).toBe(50000);
  });

  it('por dia: nada com recarga atrasada, saldo zerado ou negativo', () => {
    expect(forecast({ last_topup_on: '2026-11-01' }).per_day_cents).toBeNull();
    for (const balance_cents of [0, -100]) {
      expect(forecast({ last_checked_on: '2026-12-27', balance_cents }).per_day_cents).toBeNull();
    }
  });
});
