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

/** Resultado do rateio: partes dos outros (sem as de valor 0) e a de "eu". */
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

/** `percent` tem até 4 casas (`numeric(7,4)`): 33.3333% = 333333 / 1_000_000. */
const PERCENT_DEN = 1_000_000n;

/**
 * `true` se os pesos dos outros somam 1: não sobra nada para "eu". Aceita a diferença de
 * 0,0001% que o cadastro aceita (33,3333 × 3 = 99,9999). Os pesos de uma regra têm todos o mesmo `den`.
 */
function fullyAssigned(others: Weight[]): boolean {
  const den = others[0]?.den ?? 1n;
  const missing = den - others.reduce((s, w) => s + w.num, 0n);
  return missing * PERCENT_DEN <= den;
}

/**
 * Passa `rest` centavos para as partes, 1 de cada por vez, da maior em módulo para a menor; empate
 * segue a ordem da regra. `rest` com o sinal oposto ao das partes diminui cada uma, sem passar de 0.
 * Quem tem peso 0 não recebe.
 */
function distribute(shares: { weight: Weight; cents: bigint }[], rest: bigint): void {
  const abs = (n: bigint) => (n < 0n ? -n : n);
  const step = rest < 0n ? -1n : 1n;
  const reducing = shares.some((s) => s.cents * step < 0n);
  const order = shares
    .filter((s) => (reducing ? s.cents !== 0n : s.weight.num > 0n))
    .sort((a, b) => Number(abs(b.cents) - abs(a.cents)));
  while (rest !== 0n) {
    for (const share of order) {
      if (rest === 0n) return;
      if (reducing && share.cents === 0n) continue;
      share.cents += step;
      rest -= step;
    }
  }
}

/**
 * Divide `amountCents` pelos pesos. Cada pessoa que **não** é "eu" recebe
 * `arredonda(valor × num / den)`; "eu" fica com o resto, então a soma sempre bate com o valor e a
 * diferença de arredondamento fica com "eu". Duas exceções (BE-131, D-011), em que a diferença vai
 * para as outras pessoas e "eu" fica com 0: o resto tem o sinal oposto ao do valor, ou "eu" tem
 * peso 0 numa regra em que os outros somam 100%. Partes iguais a 0 são omitidas de `others`.
 */
export function splitAmount(amountCents: number, weights: Weight[]): SplitResult {
  if (!Number.isSafeInteger(amountCents))
    throw new RangeError('amountCents must be a safe integer');
  const amount = BigInt(amountCents);
  const others = weights
    .filter((w) => !w.isSelf)
    .map((w) => ({ weight: w, cents: divRoundHalfAwayFromZero(amount * w.num, w.den) }));
  let my = others.reduce((s, o) => s - o.cents, amount);

  const selfWeight = weights.find((w) => w.isSelf)?.num ?? 0n;
  const wrongSign = my !== 0n && my < 0n !== amount < 0n;
  if (
    my !== 0n &&
    (wrongSign || (selfWeight === 0n && fullyAssigned(others.map((o) => o.weight))))
  ) {
    distribute(others, my);
    my = 0n;
  }

  return {
    others: others
      .filter((o) => o.cents !== 0n)
      .map((o) => ({ personId: o.weight.personId, amountCents: Number(o.cents) })),
    myAmountCents: Number(my),
  };
}

/**
 * Pesos de uma divisão manual (BE-169): cada pessoa tem `parte / baseCents`, e "eu", o que sobra.
 * Aplicados ao próprio `baseCents`, devolvem as partes exatas.
 */
export function weightsFromShares(
  baseCents: number,
  shares: readonly { person_id: string; amount_cents: number }[],
): Weight[] {
  const den = BigInt(baseCents);
  const others = shares.map((s) => ({
    personId: s.person_id,
    isSelf: false,
    num: BigInt(s.amount_cents),
    den,
  }));
  const num = others.reduce((rest, w) => rest - w.num, den);
  return [{ personId: 'self', isSelf: true, num, den }, ...others];
}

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
