// Regras de negócio. Recebe o `tx` da transação e chama o repositório.
import type { Tx } from '../../db/tx.js';
import { listCycles as listCycleRows, type CycleRow } from './repository.js';
import type { CycleBody, CycleListBody, ListCyclesInput } from './schemas.js';

/** Linha de `cycles` → objeto Ciclo da API (datas `date` já chegam como string). */
export function toCycle(row: CycleRow): CycleBody {
  return {
    id: row.id,
    label: row.label,
    reference_month: row.reference_month,
    start_date: row.start_date,
    end_date: row.end_date,
    status: row.status,
    notes: row.notes,
    created_at: row.created_at.toISOString(),
    closed_at: row.closed_at ? row.closed_at.toISOString() : null,
  };
}

/** `GET {ws}/cycles` (BE-050): mais novo primeiro, com filtros de estado e de mês. */
export async function listCycles(
  tx: Tx,
  workspaceId: string,
  query: ListCyclesInput,
): Promise<CycleListBody> {
  const rows = await listCycleRows(tx, workspaceId, query);
  return { items: rows.map(toCycle) };
}
