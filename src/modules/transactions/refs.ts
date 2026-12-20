// Validação das referências e das partes de um lançamento (BE-071), reaproveitada por BE-073
// (editar) e BE-091 (recorrentes).
import type { Tx } from '../../db/tx.js';
import { ApiError, type ErrorDetail } from '../../lib/errors.js';
import { findPeople } from '../split-rules/repository.js';
import { findTransactionRefs, type AccountRefRow } from './repository.js';
import type { ShareInputValue } from './schemas.js';

export interface TransactionRefsInput {
  type: 'expense' | 'income';
  account_id: string | null;
  category_id: string | null;
  counterparty_person_id: string | null;
  split_rule_id: string | null;
}

/**
 * Confere conta, categoria, pessoa contraparte e regra de divisão. Alguma que não existe no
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
  });
  const cited = [
    ['account_id', input.account_id, refs.account],
    ['category_id', input.category_id, refs.category],
    ['counterparty_person_id', input.counterparty_person_id, refs.person],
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
