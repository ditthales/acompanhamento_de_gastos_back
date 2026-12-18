/**
 * Rateio de valores em centavos (BE-045). Aritmética exata com `BigInt`: cada proporção é uma
 * fração de inteiros, nunca um `float`, para o resultado bater ao centavo em qualquer valor.
 */

/** Método de divisão (enum `split_method` do banco). */
export type SplitMethodName = 'income_proportional' | 'percent' | 'equal';

/** Peso de uma pessoa na divisão: `num / den` do valor. */
export interface Weight {
  personId: string;
  isSelf: boolean;
  num: bigint;
  den: bigint;
}

/** Participante como vem da regra (`split_rule_participants` + `people.is_self`). */
export interface RuleParticipant {
  person_id: string;
  is_self: boolean;
  percent: number | null;
  income_cents: number | null;
}

/** Parte de uma pessoa que não é "eu". */
export interface OtherShare {
  personId: string;
  amountCents: number;
}

/** Resultado do rateio: partes dos outros (sem as de valor 0) e o resto, que fica com "eu". */
export interface SplitResult {
  others: OtherShare[];
  myAmountCents: number;
}

/** Divide `a / b` arredondando "meio para longe do zero" (igual ao `round()` do PostgreSQL). `b > 0`. */
export function divRoundHalfAwayFromZero(a: bigint, b: bigint): bigint {
  if (b <= 0n) throw new RangeError('divisor must be positive');
  const sign = a < 0n ? -1n : 1n;
  const abs = a * sign;
  const q = abs / b;
  const r = abs % b;
  return sign * (r * 2n >= b ? q + 1n : q);
}

/**
 * Divide `amountCents` pelos pesos. Cada pessoa que **não** é "eu" recebe
 * `arredonda(valor × num / den)`; "eu" fica com o resto, então a soma sempre bate com o valor e a
 * diferença de arredondamento fica com "eu". Partes iguais a 0 são omitidas de `others`.
 */
export function splitAmount(amountCents: number, weights: Weight[]): SplitResult {
  if (!Number.isSafeInteger(amountCents))
    throw new RangeError('amountCents must be a safe integer');
  const amount = BigInt(amountCents);
  const others = weights
    .filter((w) => !w.isSelf)
    .map((w) => ({
      personId: w.personId,
      amountCents: divRoundHalfAwayFromZero(amount * w.num, w.den),
    }));
  const my = others.reduce((s, o) => s - o.amountCents, amount);
  return {
    others: others
      .filter((o) => o.amountCents !== 0n)
      .map((o) => ({ personId: o.personId, amountCents: Number(o.amountCents) })),
    myAmountCents: Number(my),
  };
}

/** `percent` tem até 4 casas (`numeric(7,4)`): 33.3333% = 333333 / 1_000_000. */
const PERCENT_DEN = 1_000_000n;

/**
 * Pesos de cada participante segundo o método:
 *
 * | Método | Peso |
 * |---|---|
 * | `percent` | `round(percent × 10000) / 1_000_000` |
 * | `equal` | `1 / n` |
 * | `income_proportional` | `income_cents / Σ income_cents` |
 *
 * Renda total 0 (a validação de BE-041 impede) dá peso 0 a todos: o valor fica com "eu".
 */
export function weightsFromRule(
  method: SplitMethodName,
  participants: RuleParticipant[],
): Weight[] {
  const base = (p: RuleParticipant) => ({ personId: p.person_id, isSelf: p.is_self });
  switch (method) {
    case 'percent':
      return participants.map((p) => ({
        ...base(p),
        num: BigInt(Math.round((p.percent ?? 0) * 10_000)),
        den: PERCENT_DEN,
      }));
    case 'equal': {
      const n = BigInt(participants.length);
      return participants.map((p) => ({ ...base(p), num: 1n, den: n }));
    }
    case 'income_proportional': {
      const total = participants.reduce((s, p) => s + BigInt(p.income_cents ?? 0), 0n);
      return participants.map((p) => ({
        ...base(p),
        num: total === 0n ? 0n : BigInt(p.income_cents ?? 0),
        den: total === 0n ? 1n : total,
      }));
    }
  }
}
