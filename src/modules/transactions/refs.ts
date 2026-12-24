// Validação das referências e das partes de um lançamento (BE-071), reaproveitada por BE-073
// (editar) e BE-091 (recorrentes).
import type { Tx } from '../../db/tx.js';
import { ApiError, businessRule, type ErrorDetail } from '../../lib/errors.js';
import { findPeople, findRule } from '../split-rules/repository.js';
import { findTransactionRefs, type AccountRefRow } from './repository.js';
import type { ShareInputValue } from './schemas.js';

export interface TransactionRefsInput {
  type: 'expense' | 'income';
  account_id: string | null;
  category_id: string | null;
  counterparty_person_id: string | null;
  /** Quem pagou (BE-111), já com "eu" normalizado para `null`. */
  paid_by_person_id?: string | null;
  split_rule_id: string | null;
}

/**
 * Confere conta, categoria, pessoa contraparte, quem pagou e regra de divisão. Alguma que não existe no
 * workspace: `422 INVALID_REFERENCE`, um item por campo. Senão, junta os problemas num só
 * `422 BUSINESS_RULE`: `archived_reference` (citada arquivada) e `category_scope_mismatch`
 * (categoria só de receita numa despesa, ou o contrário). Devolve a conta, para as regras de
 * pagamento e de fatura.
 *
 * `changed` (BE-073) limita o `archived_reference` aos campos alterados: lançamento antigo de
 * conta arquivada continua editável na nota.
 */
export async function validateRefs(
  tx: Tx,
  workspaceId: string,
  input: TransactionRefsInput,
  changed?: ReadonlySet<string>,
): Promise<AccountRefRow | undefined> {
  const refs = await findTransactionRefs(tx, workspaceId, {
    accountId: input.account_id,
    categoryId: input.category_id,
    personId: input.counterparty_person_id,
    ruleId: input.split_rule_id,
    payerId: input.paid_by_person_id ?? null,
  });
  const cited = [
    ['account_id', input.account_id, refs.account],
    ['category_id', input.category_id, refs.category],
    ['counterparty_person_id', input.counterparty_person_id, refs.person],
    ['paid_by_person_id', input.paid_by_person_id, refs.payer],
    ['split_rule_id', input.split_rule_id, refs.rule],
  ] as const;

  const missing: ErrorDetail[] = cited
    .filter(([, id, row]) => id && !row)
    .map(([field]) => ({ field, issue: 'not_found' }));
  if (missing.length > 0) throw new ApiError(422, 'INVALID_REFERENCE', undefined, missing);

  const problems: ErrorDetail[] = cited
    .filter(([field, , row]) => row?.archived && (!changed || changed.has(field)))
    .map(([field]) => ({ field, issue: 'archived_reference' }));
  const scope = refs.category?.scope;
  if (scope && scope !== 'both' && scope !== input.type) {
    problems.push({ field: 'category_id', issue: 'category_scope_mismatch' });
  }
  if (problems.length > 0) throw new ApiError(422, 'BUSINESS_RULE', undefined, problems);
  return refs.account;
}

/**
 * Receita não entra em cartão (BE-159): o checklist deixa de fora o que é de cartão, e a fatura soma
 * só despesas, então ela sumiria do ciclo. Estorno é despesa negativa.
 */
export function rejectIncomeOnCard(
  type: 'expense' | 'income',
  account: AccountRefRow | undefined,
): void {
  if (type === 'income' && account?.kind === 'credit_card') {
    throw businessRule('income_on_credit_card', { field: 'account_id' });
  }
}

/**
 * Confere as partes manuais de outras pessoas. Pessoa que não existe no workspace:
 * `422 INVALID_REFERENCE`. Senão junta num só `422 BUSINESS_RULE`: `person_archived`,
 * `self_in_shares` ("eu" fica com o resto, `my_amount_cents`), `share_sign` (parte com sinal
 * diferente do valor) e `shares_exceed_amount` (Σ|parte| > |valor|). Repetir a pessoa já é
 * barrado no schema (`400`).
 */
export async function validateManualShares(
  tx: Tx,
  workspaceId: string,
  amountCents: number,
  shares: readonly ShareInputValue[],
): Promise<void> {
  const field = (i: number, name: string) => `shares.${i}.${name}`;
  const people = new Map(
    (
      await findPeople(
        tx,
        workspaceId,
        shares.map((s) => s.person_id),
      )
    ).map((p) => [p.id, p]),
  );

  const missing: ErrorDetail[] = [];
  shares.forEach((s, i) => {
    if (!people.has(s.person_id))
      missing.push({ field: field(i, 'person_id'), issue: 'not_found' });
  });
  if (missing.length > 0) throw new ApiError(422, 'INVALID_REFERENCE', undefined, missing);

  const problems: ErrorDetail[] = [];
  shares.forEach((s, i) => {
    const person = people.get(s.person_id)!;
    if (person.archived) problems.push({ field: field(i, 'person_id'), issue: 'person_archived' });
    if (person.is_self) problems.push({ field: field(i, 'person_id'), issue: 'self_in_shares' });
    if (Math.sign(s.amount_cents) !== Math.sign(amountCents)) {
      problems.push({ field: field(i, 'amount_cents'), issue: 'share_sign' });
    }
  });
  const total = shares.reduce((sum, s) => sum + Math.abs(s.amount_cents), 0);
  if (total > Math.abs(amountCents)) {
    problems.push({ field: 'shares', issue: 'shares_exceed_amount' });
  }
  if (problems.length > 0) throw new ApiError(422, 'BUSINESS_RULE', undefined, problems);
}

/**
 * Regras do lançamento pago por outra pessoa (BE-111), sobre o estado final. Junta num só
 * `422 BUSINESS_RULE`: `paid_by_requires_expense` (receita), `paid_by_with_account` (o dinheiro não
 * saiu de uma conta minha), `paid_by_with_recurring` (gerado por um recorrente),
 * `paid_by_always_settled` (`settled: false`) e `third_party_share` (parte de alguém que não sou eu
 * nem quem pagou). `sharePeople` são as pessoas das partes, com o campo de onde vieram.
 */
export function validatePaidBy(input: {
  payerId: string;
  type: 'expense' | 'income';
  account_id: string | null;
  recurring_template_id?: string | null;
  settled: boolean | undefined;
  sharePeople: readonly { field: string; person_id: string }[];
}): void {
  const problems: ErrorDetail[] = [];
  if (input.type !== 'expense') {
    problems.push({ field: 'paid_by_person_id', issue: 'paid_by_requires_expense' });
  }
  if (input.account_id) problems.push({ field: 'account_id', issue: 'paid_by_with_account' });
  if (input.recurring_template_id) {
    problems.push({ field: 'paid_by_person_id', issue: 'paid_by_with_recurring' });
  }
  if (input.settled === false) {
    problems.push({ field: 'settled', issue: 'paid_by_always_settled' });
  }
  for (const s of input.sharePeople) {
    if (s.person_id !== input.payerId) {
      problems.push({ field: s.field, issue: 'third_party_share', person_id: s.person_id });
    }
  }
  if (problems.length > 0) throw new ApiError(422, 'BUSINESS_RULE', undefined, problems);
}

/** Partes manuais no formato de `validatePaidBy`. */
export const manualSharePeople = (shares: readonly ShareInputValue[]) =>
  shares.map((s, i) => ({ field: `shares.${i}.person_id`, person_id: s.person_id }));

/** Participantes da regra, menos "eu", no formato de `validatePaidBy`. */
export async function ruleSharePeople(tx: Tx, workspaceId: string, ruleId: string) {
  const rule = await findRule(tx, workspaceId, ruleId);
  return (rule?.participants ?? [])
    .filter((p) => !p.is_self)
    .map((p) => ({ field: 'split_rule_id', person_id: p.person_id }));
}
