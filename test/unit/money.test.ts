import { describe, expect, it } from 'vitest';
import {
  divRoundHalfAwayFromZero,
  splitAmount,
  weightsFromRule,
  type RuleParticipant,
  type Weight,
} from '../../src/lib/money.js';

const EU = 'eu';
const P = 'parceira';
const M = 'mae';

/** eu 0,6 / P 0,4 por renda (900000 / 600000). */
const casal = weightsFromRule('income_proportional', [
  { person_id: EU, is_self: true, percent: null, income_cents: 900000 },
  { person_id: P, is_self: false, percent: null, income_cents: 600000 },
]);

const iguais = (n: number, withSelf = true): Weight[] =>
  weightsFromRule(
    'equal',
    Array.from({ length: n }, (_, i) => ({
      person_id: i === 0 && withSelf ? EU : `p${i}`,
      is_self: i === 0 && withSelf,
      percent: null,
      income_cents: null,
    })),
  );

const cemMae = weightsFromRule('percent', [
  { person_id: M, is_self: false, percent: 100, income_cents: null },
]);

const meioAMeio = weightsFromRule('percent', [
  { person_id: EU, is_self: true, percent: 50, income_cents: null },
  { person_id: P, is_self: false, percent: 50, income_cents: null },
]);

const total = (r: ReturnType<typeof splitAmount>) =>
  r.others.reduce((s, o) => s + o.amountCents, r.myAmountCents);

describe('lib/money: divRoundHalfAwayFromZero (BE-045)', () => {
  it.each([
    [5n, 2n, 3n],
    [-5n, 2n, -3n],
    [4n, 3n, 1n],
    [-4n, 3n, -1n],
    [7n, 4n, 2n],
    [-7n, 4n, -2n],
    [0n, 7n, 0n],
    [10n, 5n, 2n],
  ])('%s / %s = %s', (a, b, expected) => {
    expect(divRoundHalfAwayFromZero(a, b)).toBe(expected);
  });

  it('divisor zero ou negativo lança', () => {
    expect(() => divRoundHalfAwayFromZero(1n, 0n)).toThrow(RangeError);
    expect(() => divRoundHalfAwayFromZero(1n, -2n)).toThrow(RangeError);
  });
});

describe('lib/money: splitAmount, tabela da issue (BE-045)', () => {
  it.each([
    ['10000, eu 0,6 / P 0,4', 10000, casal, [[P, 4000]], 6000],
    ['10001, eu 0,6 / P 0,4', 10001, casal, [[P, 4000]], 6001],
    ['10005, eu 0,6 / P 0,4', 10005, casal, [[P, 4002]], 6003],
    [
      '100, 3 iguais',
      100,
      iguais(3),
      [
        ['p1', 33],
        ['p2', 33],
      ],
      34,
    ],
    ['−5000 (estorno), eu 0,6 / P 0,4', -5000, casal, [[P, -2000]], -3000],
    ['7990, 100% Mãe', 7990, cemMae, [[M, 7990]], 0],
    ['1, eu 0,5 / P 0,5 (0,5 → longe do zero)', 1, meioAMeio, [[P, 1]], 0],
  ] as const)('%s', (_label, amount, weights, others, mine) => {
    const result = splitAmount(amount, [...weights]);

    expect(result.others).toEqual(
      others.map(([personId, amountCents]) => ({ personId, amountCents })),
    );
    expect(result.myAmountCents).toBe(mine);
    expect(total(result)).toBe(amount);
  });
});

describe('lib/money: casos extras (BE-045)', () => {
  it('percent 33,3333 / 33,3333 / 33,3334 com 100 → soma 100', () => {
    const w = weightsFromRule('percent', [
      { person_id: EU, is_self: true, percent: 33.3333, income_cents: null },
      { person_id: 'a', is_self: false, percent: 33.3333, income_cents: null },
      { person_id: 'b', is_self: false, percent: 33.3334, income_cents: null },
    ]);

    const result = splitAmount(100, w);

    expect(result.others).toEqual([
      { personId: 'a', amountCents: 33 },
      { personId: 'b', amountCents: 33 },
    ]);
    expect(result.myAmountCents).toBe(34);
  });

  it('percent vira fração exata: 33,3333% = 333333 / 1000000', () => {
    const [w] = weightsFromRule('percent', [
      { person_id: 'a', is_self: false, percent: 33.3333, income_cents: null },
    ]);
    expect([w!.num, w!.den]).toEqual([333333n, 1000000n]);
  });

  it('income_proportional com rendas 1 e 2 (1/3 e 2/3, que não fecham em decimal)', () => {
    const w = weightsFromRule('income_proportional', [
      { person_id: EU, is_self: true, percent: null, income_cents: 1 },
      { person_id: P, is_self: false, percent: null, income_cents: 2 },
    ]);

    expect(splitAmount(100, w)).toEqual({
      others: [{ personId: P, amountCents: 67 }],
      myAmountCents: 33,
    });
    expect(splitAmount(3, w)).toEqual({
      others: [{ personId: P, amountCents: 2 }],
      myAmountCents: 1,
    });
  });

  it('valor 10^11 não perde precisão', () => {
    const result = splitAmount(100_000_000_001, casal);

    expect(result.others).toEqual([{ personId: P, amountCents: 40_000_000_000 }]);
    expect(result.myAmountCents).toBe(60_000_000_001);
  });

  it('parte 0 não entra em others; quem não é "eu" e tem peso 0 some', () => {
    const w = weightsFromRule('percent', [
      { person_id: EU, is_self: true, percent: 100, income_cents: null },
      { person_id: P, is_self: false, percent: 0, income_cents: null },
    ]);

    expect(splitAmount(5000, w)).toEqual({ others: [], myAmountCents: 5000 });
    expect(splitAmount(1, iguais(3))).toEqual({ others: [], myAmountCents: 1 });
  });

  it('renda total 0 dá peso 0 a todos: o valor fica com "eu"', () => {
    const w = weightsFromRule('income_proportional', [
      { person_id: EU, is_self: true, percent: null, income_cents: 0 },
      { person_id: P, is_self: false, percent: null, income_cents: 0 },
    ]);

    expect(splitAmount(1000, w)).toEqual({ others: [], myAmountCents: 1000 });
  });

  it('valor que não é inteiro seguro lança', () => {
    expect(() => splitAmount(1.5, casal)).toThrow(RangeError);
    expect(() => splitAmount(Number.MAX_SAFE_INTEGER + 1, casal)).toThrow(RangeError);
  });

  it('propriedade: em 1000 combinações aleatórias a soma bate e cada parte tem o sinal do valor', () => {
    // Gerador determinístico (LCG) para o teste ser reproduzível.
    let seed = 20261218;
    const rand = (max: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed % max;
    };
    const sign = (n: number) => Math.sign(n);

    for (let i = 0; i < 1000; i++) {
      const n = 2 + rand(9); // 2 a 10 participantes, "eu" sempre o primeiro
      const method = (['equal', 'income_proportional', 'percent'] as const)[rand(3)]!;
      let participants: RuleParticipant[] = Array.from({ length: n }, (_, k) => ({
        person_id: k === 0 ? EU : `p${k}`,
        is_self: k === 0,
        percent: null,
        income_cents: method === 'income_proportional' ? 1 + rand(2_000_000) : null,
      }));
      if (method === 'percent') {
        // Percentuais em décimos de milésimo somando exatamente 1_000_000 (= 100%).
        let left = 1_000_000;
        participants = participants.map((p, k) => {
          const part = k === n - 1 ? left : rand(left + 1);
          left -= part;
          return { ...p, percent: part / 10_000 };
        });
      }
      const amount = (rand(2) ? 1 : -1) * (1 + rand(100_000_000));

      const result = splitAmount(amount, weightsFromRule(method, participants));

      expect(total(result)).toBe(amount);
      for (const o of result.others) expect(sign(o.amountCents)).toBe(sign(amount));
      expect([0, sign(amount)]).toContain(sign(result.myAmountCents));
    }
  });
});
