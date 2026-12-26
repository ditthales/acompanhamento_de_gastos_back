// O serviço único que transforma (valor, regra) em partes por pessoa (BE-045). Lançamentos
// (BE-071/073), parcelas (BE-087), recorrentes (BE-094) e a reaplicação de regra (BE-043) chamam
// só `computeShares`/`replaceShares`: nenhum outro arquivo grava em `transaction_shares`.
import type { Tx } from '../../db/tx.js';
import { ApiError } from '../../lib/errors.js';
import {
  splitAmount,
  weightsFromRule,
  type OtherShare,
  type SplitResult,
} from '../../lib/money.js';
import { findRule } from './repository.js';

/**
 * Partes de `amountCents` pela regra `ruleId` do workspace (arquivada também, para recalcular o
 * que já a usa). Regra inexistente → `422 INVALID_REFERENCE` (`field: split_rule_id`).
 */
export async function computeShares(
  tx: Tx,
  workspaceId: string,
  amountCents: number,
  ruleId: string,
): Promise<SplitResult> {
  const rule = await findRule(tx, workspaceId, ruleId);
  if (!rule) {
    throw new ApiError(422, 'INVALID_REFERENCE', undefined, [
      { field: 'split_rule_id', issue: 'not_found' },
    ]);
  }
  return splitAmount(amountCents, weightsFromRule(rule.method, rule.participants));
}

/**
 * Troca as partes do lançamento: com regra, as de `computeShares`; sem ela, as de
 * `manual`; sem regra e sem `manual`, o lançamento fica 100% de "eu" (sem
 * partes). Só as partes dos outros são gravadas, e as de valor 0 não. A parte que não mudou não é
 * regravada, para não aparecer no histórico (BE-170).
 */
export async function replaceShares(
  tx: Tx,
  workspaceId: string,
  transactionId: string,
  amountCents: number,
  ruleId: string | null,
  manual?: OtherShare[],
): Promise<void> {
  const others = ruleId
    ? (await computeShares(tx, workspaceId, amountCents, ruleId)).others
    : (manual ?? []);
  const rows = others
    .filter((o) => o.amountCents !== 0)
    .map((o) => ({ person_id: o.personId, amount_cents: o.amountCents }));
  await tx.query(
    `DELETE FROM transaction_shares
      WHERE workspace_id = $1 AND transaction_id = $2 AND person_id <> ALL ($3::uuid[])`,
    [workspaceId, transactionId, rows.map((r) => r.person_id)],
  );
  if (rows.length === 0) return;
  await tx.query(
    `INSERT INTO transaction_shares (workspace_id, transaction_id, person_id, amount_cents)
     SELECT $1, $2, x.person_id, x.amount_cents
       FROM jsonb_to_recordset($3::jsonb) AS x(person_id uuid, amount_cents bigint)
     ON CONFLICT (transaction_id, person_id) DO UPDATE SET amount_cents = EXCLUDED.amount_cents
      WHERE transaction_shares.amount_cents <> EXCLUDED.amount_cents`,
    [workspaceId, transactionId, JSON.stringify(rows)],
  );
}
