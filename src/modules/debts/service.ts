// Regras de negócio. Recebe o `tx` da transação e chama o repositório.
import type { Tx } from '../../db/tx.js';
import { notFound } from '../../lib/errors.js';
import { listMyDebtCycles, listMyDebtItems, listMyDebts, type DebtRow } from './repository.js';
import type { DebtBody, DebtDetailBody } from './schemas.js';

const base = (row: DebtRow) => ({
  person_id: row.person_id,
  owner_name: row.owner_name,
  workspace_name: row.workspace_name,
  total_balance_cents: row.total_balance_cents,
});

/** `GET /v1/debts` (BE-183). */
export async function getDebts(tx: Tx): Promise<{ items: DebtBody[] }> {
  const rows = await listMyDebts(tx);
  return {
    items: rows.map((row) => ({
      ...base(row),
      current_cycle: row.current_cycle_id
        ? {
            cycle_id: row.current_cycle_id,
            label: row.current_cycle_label!,
            balance_cents: row.current_balance_cents!,
            pending_cents: row.current_pending_cents!,
          }
        : null,
    })),
  };
}

/** `GET /v1/debts/{personId}` (BE-183). Cadastro que não é (ou deixou de ser) dela: `404`. */
export async function getDebt(
  tx: Tx,
  personId: string,
  cycleId: string | undefined,
): Promise<DebtDetailBody> {
  const row = (await listMyDebts(tx)).find((d) => d.person_id === personId);
  if (!row) throw notFound();
  const cycles = await listMyDebtCycles(tx, personId);
  if (!cycleId) return { ...base(row), cycles };
  if (!cycles.some((c) => c.cycle_id === cycleId)) throw notFound();
  return { ...base(row), cycles, items: await listMyDebtItems(tx, personId, cycleId) };
}
