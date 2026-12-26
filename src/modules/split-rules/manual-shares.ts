// Divisão manual de um parcelamento ou de um recorrente (BE-169): as partes das outras pessoas, que
// cada lançamento gerado recebe por `replaceShares`. Aqui só se grava o cadastro.
import type { Tx } from '../../db/tx.js';
import { businessRule } from '../../lib/errors.js';
import { splitAmount, weightsFromShares, type OtherShare } from '../../lib/money.js';
import { validateManualShares } from '../transactions/refs.js';
import type { ShareInputValue } from '../transactions/schemas.js';

/** Tabela das partes → coluna do dono. */
const OWNER_COLUMN = {
  installment_plan_shares: 'installment_plan_id',
  recurring_template_shares: 'recurring_template_id',
} as const;
type SharesTable = keyof typeof OWNER_COLUMN;

/** Parte de uma pessoa no cadastro, com o nome (o `Share` da API). */
export interface ManualShareRow {
  person_id: string;
  person_name: string;
  amount_cents: number;
}

/** Coluna `shares` de uma consulta: as partes do dono `ownerId` (expressão SQL), por nome. */
export const manualSharesColumn = (table: SharesTable, ownerId: string) =>
  `COALESCE((SELECT json_agg(json_build_object('person_id', ms.person_id, 'person_name', mp.name,
                                               'amount_cents', ms.amount_cents)
                             ORDER BY lower(mp.name), mp.id)
               FROM ${table} ms JOIN people mp ON mp.id = ms.person_id
              WHERE ms.${OWNER_COLUMN[table]} = ${ownerId}), '[]') AS shares`;

/** Troca as partes do cadastro pelas novas, sem regravar a que não mudou (BE-170). */
export async function saveManualShares(
  tx: Tx,
  table: SharesTable,
  workspaceId: string,
  ownerId: string,
  shares: readonly ShareInputValue[],
): Promise<void> {
  const owner = OWNER_COLUMN[table];
  await tx.query(
    `DELETE FROM ${table}
      WHERE workspace_id = $1 AND ${owner} = $2 AND person_id <> ALL ($3::uuid[])`,
    [workspaceId, ownerId, shares.map((s) => s.person_id)],
  );
  if (shares.length === 0) return;
  await tx.query(
    `INSERT INTO ${table} (workspace_id, ${owner}, person_id, amount_cents)
     SELECT $1, $2, x.person_id, x.amount_cents
       FROM jsonb_to_recordset($3::jsonb) AS x(person_id uuid, amount_cents bigint)
     ON CONFLICT (${owner}, person_id) DO UPDATE SET amount_cents = EXCLUDED.amount_cents
      WHERE ${table}.amount_cents <> EXCLUDED.amount_cents`,
    [workspaceId, ownerId, JSON.stringify(shares)],
  );
}

interface SplitInput {
  split_rule_id?: string | null | undefined;
  shares?: ShareInputValue[] | undefined;
}

export interface ResolvedSplit {
  split_rule_id: string | null;
  shares: ShareInputValue[];
}

/**
 * Divisão do cadastro depois do `POST` (sem `current`) ou do `PATCH`, com as regras do lançamento
 * (BE-071, BE-073): regra e partes juntas dão `split_and_shares`; partes sem regra a substituem; uma
 * regra apaga as partes. As partes mantidas precisam caber em `amountCents`
 * (`shares_exceed_amount`), e as novas passam por `validateManualShares`.
 */
export async function resolveManualSplit(
  tx: Tx,
  workspaceId: string,
  amountCents: number,
  input: SplitInput,
  current: ResolvedSplit = { split_rule_id: null, shares: [] },
): Promise<ResolvedSplit> {
  if (input.split_rule_id && input.shares?.length) {
    throw businessRule('split_and_shares', { field: 'shares' });
  }
  const kept = input.shares === undefined ? current.split_rule_id : null;
  const ruleId = input.split_rule_id === undefined ? kept : input.split_rule_id;
  if (ruleId) return { split_rule_id: ruleId, shares: [] };

  if (input.shares) {
    await validateManualShares(tx, workspaceId, amountCents, input.shares);
    return { split_rule_id: null, shares: input.shares };
  }
  const shares = current.shares.map(({ person_id, amount_cents }) => ({ person_id, amount_cents }));
  if (shares.reduce((sum, s) => sum + s.amount_cents, 0) > amountCents) {
    throw businessRule('shares_exceed_amount', { field: 'shares' });
  }
  return { split_rule_id: null, shares };
}

/**
 * Partes manuais no formato de `replaceShares`. `baseCents` é o valor a que elas se referem; com
 * outro `amountCents` (a primeira parcela diferente), cada pessoa fica com a mesma proporção.
 */
export function manualSharesOf(
  shares: readonly ShareInputValue[],
  baseCents: number,
  amountCents: number = baseCents,
): OtherShare[] {
  if (shares.length === 0) return [];
  return splitAmount(amountCents, weightsFromShares(baseCents, shares)).others;
}
